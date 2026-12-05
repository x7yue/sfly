// 新建会话时 prompt 的结果未知、控制面补发中止等结局期间，别人对这个会话说了话（#768）：会话不删（那句话不跟着没了），
// 结局写下之后那句话开始第 2 轮，助手服务那边任何时刻只有一轮。真实控制面 + 真实数据库 + 进程内的假助手服务
// （support/fake-assistant.ts）。
//
// 单独一个文件、一个控制面：这条用例要把中止的回应扣在助手服务那里（`abortHold`），等别人的话拿到 200 才放行。
// 控制面从发出中止那一刻起才开始等结局、到期补结局（`SessionService.#settled`），而它要等中止的回应回来才走到这一步，
// 所以别人的话一定落在「正在停止」的窗口里，跟机器快慢无关，不用靠把期限放长去赶。
// `session-assistant.test.ts` 里那个 describe 的控制面把命令超时设成 150 毫秒，中止的回应扣不住（150 毫秒就超时了）；
// 这里把命令超时放到比单个用例的超时（20 秒）还长，扣着的中止不会先超时，别人的话什么时候到都不影响。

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

/** 一个会话的当前行（直接读库）；没有这个会话时是 `undefined`。 */
async function sessionRow(cp: TestControlPlane, id: string) {
	const client = new pg.Client({ connectionString: cp.database.url });
	await client.connect();
	try {
		const { rows } = await client.query("select status from sessions where id = $1", [id]);
		return rows[0] as { status: string } | undefined;
	} finally {
		await client.end();
	}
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
		// 助手服务停得比期限慢得多：不会先带回结局，要走控制面到期补结局那一支——「没碰过才删」在这一支上，助手服务先带回结局的话
		// 这个判断根本没走到，用例就空了。
		assistant.stopSettleMs = 60_000;
		// 第一个 `prompt` 的回应出错（助手服务其实收下了这一轮）：控制面不知道这一轮有没有开始，先 503、后台补发中止。
		assistant.promptAcceptedThenReply = () => ({
			status: 500,
			code: "start_failed",
			message: "回应出错了",
		});
		// 中止的回应扣住，等别人的话拿到 200 才放行。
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
			// 会话还在；这一轮的结局是控制面到期补的（失败，不是助手服务带回的），写下之后那句话开始了第 2 轮（助手服务的第 1 轮
			// 还没有结束，第 2 轮的 prompt 到了登记着等它，没有被回 409）。
			expect(await sessionRow(cp, id)).toBeDefined();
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
