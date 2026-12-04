// `SessionService.idle()` 等后台的事做完，**包括后台的事再起的后台**（#1073 同步点 F4）：测试和关闭都靠它等；只等一轮的话，
// 排队开始的会话里再起的「补发中止、等结局」还在跑，idle() 就返回了。
// 原来只有 session-assistant.test.ts 里一条用例碰到它，靠的是时间上的先后（偶尔漏判）：这里用闸门把先后定死。
// 真实控制面 + 真实数据库 + 进程内的假助手服务（support/fake-assistant.ts）。

import type { SessionView } from "@sfly/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { FakeAssistant } from "./support/fake-assistant.js";
import type { ManualClock } from "./support/manual-clock.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";
import { asUsers } from "./support/user-api.js";

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const WORKBENCH = "workbench-idle";

describe("idle() 等后台再起的后台（同步点 F4）", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let assistant: FakeAssistant;
	let workbench: FakeAgent;

	beforeAll(async () => {
		assistant = await FakeAssistant.start();
		cp = await startTestControlPlane({
			assistantUrl: assistant.url,
			assistantSecret: assistant.secret,
			workbenchAgent: WORKBENCH,
			assistantReconnectMs: { min: 20, max: 100 },
			sessionStopGraceMs: 10_000,
		});
		api = new ApiClient(asUsers(cp));
		workbench = await FakeAgent.connect(
			cp.grpcUrl,
			{ name: WORKBENCH, peer: { port: 7012, publicAddress: "10.0.0.22" } },
			{ clock: cp.clock },
		);
		await assistant.connected();
	}, 60_000);

	afterAll(async () => {
		await workbench?.disconnect();
		await cp?.close();
		await assistant?.close();
	});

	const create = async (text: string, nickname: string) => {
		const res = await api.post("/projects/default/sessions", { text }, nickname);
		(cp.clock as ManualClock).advance(1_000);
		return json<SessionView>(res);
	};
	const statusOf = async (id: string) =>
		(await json<SessionView>(await api.get(`/sessions/${id}`))).status;

	it("排队开始的会话 prompt 结果未知、再起「补发中止、等结局」的后台：idle() 要等它做完才返回，不是只等排队开始的那一轮", async () => {
		const a = await create("甲", "alice");
		const b = await create("乙", "bob"); // 项目里甲在做，乙排队
		// 乙的 prompt 助手服务收下了、回应被闸门扣着，放行时回 500（收下了、回应出错：结果未知）。
		let release: () => void = () => {};
		assistant.promptHold = new Promise<void>((resolve) => {
			release = resolve;
		});
		assistant.promptAcceptedThenReply = (prompt) =>
			prompt.sessionId === b.id
				? { status: 500, code: "start_failed", message: "回应出错了" }
				: undefined;
		try {
			assistant.emit(a.id, 1, {
				type: "turn_end",
				turn: 1,
				outcome: "completed",
				reason: "测试",
				steps: 1,
				model_calls: 1,
				duration_ms: 1000,
				usage: { input: 10, output: 5, cache_read: 0, cache_write: 0 },
			});
			// 甲的结局触发后台开始乙；乙的 prompt 到了助手服务、回应被扣着：这时后台只有「开始排队的」这一件，还没有再起的那一件。
			await eventually(() =>
				expect(assistant.prompts.map((p) => p.sessionId)).toEqual([a.id, b.id]),
			);
			const idling = cp.current.sessionService.idle();
			release(); // 回应放行（500）：结果未知，开始乙的那件事在返回之前起了后台的「补发中止、等结局」，随后自己做完
			await idling;
			// 再起的后台也做完了：中止发出去了，助手服务带回了乙这一轮的结局，乙回到空闲。只等第一件的话，这时中止还在路上、乙仍是在做。
			expect(assistant.abortRequests).toEqual([{ sessionId: b.id, turn: 1 }]);
			expect(await statusOf(b.id)).toBe("idle");
		} finally {
			release();
			assistant.promptHold = undefined;
			assistant.promptAcceptedThenReply = () => undefined;
		}
	}, 30_000);
});
