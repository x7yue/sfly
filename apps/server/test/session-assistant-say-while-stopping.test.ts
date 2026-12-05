// 新建会话时 prompt 结果未知、控制面补发中止等结局期间，别人对这个会话说了话（#768）：会话不删，结局写下之后那句话开始第 2 轮，助手服务那边任何时刻只有一轮。

import type { AssistantEvent, PersistedSessionEvent, SessionDetailResponse } from "@sfly/schema";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { FakeAssistant } from "./support/fake-assistant.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";
import { asUsers } from "./support/user-api.js";

const WORKBENCH = "workbench-a";
const USAGE = { input: 10, output: 5, cache_read: 0, cache_write: 0 };
const stoppedEnd = (turn: number): AssistantEvent => ({
	type: "turn_end",
	turn,
	outcome: "stopped",
	reason: "用户停止了这一轮",
	steps: 0,
	model_calls: 0,
	duration_ms: 0,
	usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
});
const turnEnd = (turn: number): AssistantEvent => ({
	type: "turn_end",
	turn,
	outcome: "completed",
	reason: "助手已完成",
	steps: 1,
	model_calls: 1,
	duration_ms: 1000,
	usage: USAGE,
});

async function query<T>(cp: TestControlPlane, sql: string, params: unknown[] = []): Promise<T[]> {
	const client = new pg.Client({ connectionString: cp.database.url });
	await client.connect();
	try {
		return (await client.query(sql, params)).rows as T[];
	} finally {
		await client.end();
	}
}

/** 一个会话的当前行（直接读库）；没有这个会话时是 `undefined`。 */
async function sessionRow(cp: TestControlPlane, id: string) {
	return (
		await query<{ status: string }>(cp, "select status from sessions where id = $1", [id])
	)[0];
}

/** 库里全部会话的 ID。 */
async function sessionIds(cp: TestControlPlane): Promise<string[]> {
	return (await query<{ id: string }>(cp, "select id from sessions")).map((row) => row.id);
}

/** 一个会话的持久事件（读接口，最新的一页）。 */
async function eventsOf(api: ApiClient, id: string): Promise<PersistedSessionEvent[]> {
	return (await api.getJson<SessionDetailResponse>(`/sessions/${id}`)).events;
}

describe("新建会话 prompt 结果未知：等结局期间别人说了话", () => {
	let assistant: FakeAssistant;
	let cp: TestControlPlane;
	let workbench: FakeAgent;
	let api: ApiClient;

	beforeAll(async () => {
		assistant = await FakeAssistant.start();
		cp = await startTestControlPlane({
			assistantUrl: assistant.url,
			assistantSecret: assistant.secret,
			workbenchAgent: WORKBENCH,
			assistantReconnectMs: { min: 20, max: 100 },
			// 命令超时比用例长：扣着的中止不会先超时（session-assistant.test.ts 里那个控制面是 150 毫秒，扣不住）。
			assistantCommandTimeoutMs: 60_000,
		});
		api = new ApiClient(asUsers(cp));
		workbench = await FakeAgent.connect(
			cp.grpcUrl,
			{ name: WORKBENCH, peer: { port: 7001, publicAddress: "10.0.0.5" } },
			{ clock: cp.clock },
		);
		await assistant.connected();
	}, 60_000);
	afterAll(async () => {
		await workbench?.disconnect();
		await cp?.close();
		await assistant?.close();
	});

	/** 等后台在做的事做完（`prompt` 结果未知时，补发中止、等到结局或到期再补结局都在后台）。 */
	const settled = () => cp.current.sessionService.idle();

	it("别人在中止发出之后、结局写下之前对它说了话：会话不删，结局写下之后那句话开始第 2 轮；助手服务那边任何时刻只有一轮", async () => {
		// 停止等结局的期限（`stopGraceMs`，默认 23 秒）缩短：这条用例要等到它到期。从发出中止那一刻起算。
		(cp.current.sessionService as unknown as { deps: { stopGraceMs?: number } }).deps.stopGraceMs =
			300;
		// 助手服务停得比期限慢得多，不会先带回结局：要走控制面到期补结局那一支，「没碰过才删」才被走到。
		assistant.stopSettleMs = 60_000;
		// 第一个 `prompt` 的回应出错（助手服务其实收下了这一轮）：控制面不知道这一轮有没有开始，先 503、后台补发中止。
		assistant.promptAcceptedThenReply = () => ({
			status: 500,
			code: "start_failed",
			message: "回应出错了",
		});
		// 中止的回应扣住，等别人的话拿到 200 才放行：控制面等到中止的回应回来才开始等结局，别人的话一定落在「在停止」的窗口里。
		let release!: () => void;
		assistant.abortHold = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			const res = await api.post("/projects/default/sessions", { text: "冷启动很慢" });
			expect(res.status).toBe(503);
			const id = assistant.prompts.at(-1)?.sessionId as string;
			// 只有第一个 `prompt` 出错：之后那句话开始的第 2 轮的 `prompt` 照常回应（不然它也出错，又补发一次中止）。
			assistant.promptAcceptedThenReply = () => undefined;
			expect((await sessionRow(cp, id))?.status).toBe("running");
			// 中止已经到了助手服务、回应还扣着，这一轮在助手服务那边在停止；控制面在等中止的回应，还没开始等结局。
			await eventually(
				() => expect(assistant.abortRequests).toEqual([{ sessionId: id, turn: 1 }]),
				10_000,
			);
			expect(assistant.stoppingTurn(id)).toBe(1);
			// 别人对它说话：新的一轮的开头，排在后面（200）。
			const said = await api.post(`/sessions/${id}/messages`, { text: "等的时候说的话" }, "bob");
			expect(said.status).toBe(200);
			release();
			await settled();
			// 会话还在、库里只有这一条；这一轮的结局是控制面到期补的（失败），助手服务的第 1 轮还在停止，第 2 轮的 prompt 登记着等它。
			expect(await sessionIds(cp)).toEqual([id]);
			expect(assistant.stoppingTurn(id)).toBe(1);
			expect(assistant.pendingTurn(id)).toBe(2);
			expect(
				assistant.prompts
					.filter((p) => p.sessionId === id)
					.map((p) => [p.sessionId, p.body.turn, p.body.text]),
			).toEqual([
				[id, 1, "冷启动很慢"],
				[id, 2, "等的时候说的话"],
			]);
			const events = await eventsOf(api, id);
			expect(events.filter((e) => e.type === "turn_started")).toHaveLength(2);
			const ends = events.filter((e) => e.type === "turn_end");
			expect(ends).toHaveLength(1);
			expect(ends[0]).toMatchObject({ turn: 1, outcome: "failed" });
			// 助手服务那边迟到的第 1 轮 stopped：第 2 轮从等待变成在做，没有同时两轮。
			assistant.emit(id, 1, stoppedEnd(1));
			expect(assistant.stoppingTurn(id)).toBeUndefined();
			expect(assistant.pendingTurn(id)).toBeUndefined();
			// 收尾：第 2 轮做完。
			assistant.emit(id, 2, turnEnd(2));
			await eventually(async () => expect((await sessionRow(cp, id))?.status).toBe("idle"));
		} finally {
			release();
			assistant.abortHold = undefined;
			assistant.promptAcceptedThenReply = () => undefined;
			assistant.stopSettleMs = 0;
			await settled();
		}
	});
});
