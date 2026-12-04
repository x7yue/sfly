// 控制面一侧停止协议状态机的同步点（#544、#1073）：`SessionService` 里交接、排队、停止、结束共用一组状态（`#stopping`、`#endings`、
// `#handOvers`、`#waiters`、`#paused`、`#closing`），先后顺序就是正确性。#1073 把这些同步点列成清单，每一条用变异检查（把先后对调、
// 删掉那一步）确认有测试会红。`session-queue.test.ts`、`session-assistant.test.ts` 守住了大部分；这个文件补的是原来「改坏了测试也全绿」的
// 那几条：每个用例的标题写它守的是哪一步的先后，窗口只有一次读库、一次 `await` 那么长的，用对存储方法的 spy 把窗口撑开
// （和 session-queue.test.ts 里「读发起人登录名」的用例同一个办法）。
// 真实控制面 + 真实数据库 + 进程内的假助手服务（support/fake-assistant.ts）。

import type {
	AssistantEvent,
	PersistedSessionEvent,
	SessionDetailResponse,
	SessionView,
} from "@sfly/schema";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "../src/actor.js";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { FakeAssistant } from "./support/fake-assistant.js";
import type { ManualClock } from "./support/manual-clock.js";
import { seedSession } from "./support/sessions.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";
import { asUsers } from "./support/user-api.js";

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const WORKBENCH = "workbench-sync";
const USAGE = { input: 10, output: 5, cache_read: 0, cache_write: 0 };
const turnEnd = (turn: number, outcome: "completed" | "stopped" = "completed"): AssistantEvent => ({
	type: "turn_end",
	turn,
	outcome,
	reason: "测试",
	steps: 1,
	model_calls: 1,
	duration_ms: 1000,
	usage: USAGE,
});

/** 手动放行的闸门：`opened` 在调用 `open()` 之后才 resolve。用例用它撑开窗口（拖住某一步、到点放行），不靠睡多久。 */
const gate = () => {
	let open: () => void = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
};

/** 一个会话的当前行（直接读库）。 */
async function row(cp: TestControlPlane, id: string) {
	const client = new pg.Client({ connectionString: cp.database.url });
	await client.connect();
	try {
		const { rows } = await client.query("select * from sessions where id = $1", [id]);
		return rows[0] as { status: string; queued_at: Date | null; current_turn: number } | undefined;
	} finally {
		await client.end();
	}
}

describe("停止协议状态机的同步点（控制面一侧）", () => {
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
		});
		api = new ApiClient(asUsers(cp));
		workbench = await FakeAgent.connect(
			cp.grpcUrl,
			{ name: WORKBENCH, peer: { port: 7011, publicAddress: "10.0.0.21" } },
			{ clock: cp.clock },
		);
		await assistant.connected();
	}, 60_000);

	afterAll(async () => {
		await workbench?.disconnect();
		await cp?.close();
		await assistant?.close();
	});

	beforeEach(async () => {
		await cp.current.sessionService.idle();
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			await client.query("delete from sessions");
		} finally {
			await client.end();
		}
		assistant.prompts.length = 0;
		assistant.aborts.length = 0;
		assistant.abortRequests.length = 0;
		assistant.abortMarks.clear();
		assistant.abortAttempts = 0;
		assistant.steers.length = 0;
		assistant.ends.length = 0;
		assistant.endedByAbort.length = 0;
		assistant.promptReply = () => undefined;
		assistant.abortReply = () => undefined;
		assistant.steerReply = () => undefined;
		assistant.endReply = () => undefined;
		assistant.stopSettleMs = 0;
		assistant.endDelayMs = 0;
		assistant.abortDelayMs = 0;
		assistant.promptDelayMs = 0;
		assistant.steerDelayMs = 0;
		assistant.promptHold = undefined;
		assistant.abortHold = undefined;
		assistant.steerHold = undefined;
		assistant.log.length = 0;
		assistant.strictTurns = true;
		assistant.health = () => assistant.healthy();
		stopGrace(300);
	});

	/** 停止等结局的期限（`SessionService` 的 `stopGraceMs`，这个文件里的控制面默认 300 毫秒）；每个用例开始时恢复。 */
	const stopGrace = (ms: number) => {
		(cp.current.sessionService as unknown as { deps: { stopGraceMs?: number } }).deps.stopGraceMs =
			ms;
	};

	/**
	 * 截下「停止等结局」的宽限计时：宽限设成 `GRACE_HELD_MS`（10 分钟），这么长的 `setTimeout` 只有等结局那一处会用，换成一个到不了的计时，
	 * 宽限永远不会自己到期。用例断言「停止在宽限到期之前就返回了」，返回就只能来自结局写下时的叫醒，不看机器快慢。
	 * `release()` 放走截下的计时（用例收尾用：变异下停止没有返回，放走它让停止结束）。
	 */
	const GRACE_HELD_MS = 600_000;
	const holdGraceTimers = () => {
		const real = globalThis.setTimeout as unknown as (
			run: () => void,
			ms?: number,
			...rest: unknown[]
		) => NodeJS.Timeout;
		const held: Array<() => void> = [];
		const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			run: () => void,
			ms?: number,
			...rest: unknown[]
		) => {
			if (typeof ms === "number" && ms > GRACE_HELD_MS - 60_000 && ms <= GRACE_HELD_MS) {
				held.push(run);
				return real(() => {}, 2 ** 31 - 1).unref();
			}
			return real(run, ms, ...rest);
		}) as unknown as typeof setTimeout);
		return {
			release: () => {
				for (const run of held.splice(0)) run();
			},
			restore: () => spy.mockRestore(),
		};
	};

	/**
	 * 扣住第 1 轮的 prompt 的回应：助手服务收下了（这一轮已经登记、开始），回应被闸门扣着，放行（`replyPrompt()`）时回的是 500——收下了、
	 * 回应出错，对控制面和回应超时一样是「结果未知」（`promptMayHaveStarted`）。先后由闸门定，不靠命令的超时期限和机器快慢。
	 * `afterAccepted()`：prompt 到了之后调，之后的 prompt（第 2 轮）不再扣；已经在等的那个仍拿着刚才的闸门。
	 */
	const holdPrompt = () => {
		const replied = gate();
		assistant.promptHold = replied.opened;
		assistant.promptAcceptedThenReply = (prompt) =>
			prompt.body.turn === 1
				? { status: 500, code: "start_failed", message: "回应出错了" }
				: undefined;
		return {
			// 之后的 prompt（第 2 轮）不再扣；已经在等的那一个仍拿着刚才的闸门。
			afterAccepted: () => {
				assistant.promptHold = undefined;
			},
			replyPrompt: replied.open,
		};
	};

	/** 控制面的时钟是手动的：每次建会话、说话之后走一秒，排队的先后（`queued_at`）才分得出来。 */
	const tick = () => (cp.clock as ManualClock).advance(1_000);
	const create = async (text: string, nickname = "alice") => {
		const res = await api.post("/projects/default/sessions", { text }, nickname);
		tick();
		return res;
	};
	const say = async (id: string, text: string, nickname = "alice") => {
		const res = await api.post(`/sessions/${id}/messages`, { text }, nickname);
		tick();
		return res;
	};
	const detail = async (id: string) =>
		json<SessionDetailResponse>(await api.get(`/sessions/${id}`));
	const view = async (id: string) => json<SessionView>(await api.get(`/sessions/${id}`));
	const spokenLast = async (id: string) =>
		(await detail(id)).events.filter((e) => e.type === "user_message").at(-1);
	const actor: Actor = { name: "alice", via: null, userId: null, token: null, sessionId: null };
	/** 建一个会话并让它做完它的第一轮（空闲）。 */
	const idleSession = async (text = "先做一件事") => {
		const created = await json<SessionView>(await create(text));
		assistant.emit(created.id, 1, turnEnd(1));
		await eventually(async () => expect((await row(cp, created.id))?.status).toBe("idle"));
		return created;
	};

	/**
	 * 单独起一个控制面（关闭、命令超时的用例用：关闭是不可逆的，不能用共用的那个）：工作台是它自己的 Agent，命令的期限、停止的宽限按用例给。
	 * 用例做完恢复假助手服务的旋钮。
	 */
	let planes = 0;
	const withPlane = async (
		options: { assistantCommandTimeoutMs?: number; sessionStopGraceMs?: number },
		run: (ctx: { plane: TestControlPlane; planeApi: ApiClient }) => Promise<void>,
	) => {
		const name = `workbench-sync-${++planes}`;
		const plane = await startTestControlPlane({
			assistantUrl: assistant.url,
			assistantSecret: assistant.secret,
			workbenchAgent: name,
			assistantReconnectMs: { min: 20, max: 100 },
			...options,
		});
		const planeWorkbench = await FakeAgent.connect(
			plane.grpcUrl,
			{ name, peer: { port: 7100 + planes, publicAddress: `10.0.1.${planes}` } },
			{ clock: plane.clock },
		);
		try {
			await assistant.connected(2);
			await run({ plane, planeApi: new ApiClient(asUsers(plane)) });
		} finally {
			assistant.promptDelayMs = 0;
			assistant.abortDelayMs = 0;
			assistant.promptHold = undefined;
			assistant.abortHold = undefined;
			assistant.steerHold = undefined;
			assistant.promptAcceptedThenReply = () => undefined;
			assistant.abortReply = () => undefined;
			await planeWorkbench.disconnect();
			await plane.close();
		}
	};

	describe("停止", () => {
		it("中止的回应还在路上时说话：这句话排在这一轮后面（不是插话）——「正在停止」在发出中止的 await 之前就记上了", async () => {
			stopGrace(8_000);
			// 助手服务收下了中止，回应由闸门扣着；这一轮的结局也由测试发（不靠假助手服务睡多久再发），发言和排位的断言做完才放行。
			assistant.strictTurns = false;
			const abortReplied = gate();
			assistant.abortHold = abortReplied.opened;
			const first = await json<SessionView>(await create("第一件事"));
			let ended = false;
			const endFirst = () => {
				if (ended) return;
				ended = true;
				assistant.emit(first.id, 1, turnEnd(1, "stopped"));
			};
			// 控制面自己补结局（宽限到期才会）要走 `appendTurnEnd`；助手服务带回的结局走的是另一条路，不经过它。
			const supplied = vi.spyOn(cp.current.sessions, "appendTurnEnd");
			try {
				const stopping = api.postEmpty(`/sessions/${first.id}/stop`);
				// 助手服务已经收到中止，回应被闸门扣着、没有回到控制面：这时记号要已经记上。
				await eventually(async () => expect(assistant.aborts).toEqual([first.id]));
				const said = await say(first.id, "中止的回应还没回来时说的话");
				expect(said.status).toBe(200);
				expect(assistant.steers).toHaveLength(0);
				expect(await spokenLast(first.id)).toMatchObject({
					text: "中止的回应还没回来时说的话",
					steer: false,
				});
				expect(await view(first.id)).toMatchObject({ status: "running", queue_position: 1 });
				abortReplied.open(); // 断言都做完了：回应放行，助手服务带回这一轮的结局
				endFirst();
				expect((await stopping).status).toBe(200);
				// 等的是「这一轮」的结局：第 1 轮结束、排着的话马上开始了第 2 轮（会话仍是在做）时，停止也算等到了，不是等到宽限
				// 到期再由控制面补一条结局。到期才补的话 `appendTurnEnd` 会被调用（不看用了多久，慢机器上也一样）。
				expect(supplied).not.toHaveBeenCalled();
			} finally {
				abortReplied.open();
				endFirst(); // 断言抛错时也让停止结束
				supplied.mockRestore();
			}
			await eventually(() =>
				expect(assistant.prompts.at(-1)).toMatchObject({
					sessionId: first.id,
					body: { turn: 2, text: "中止的回应还没回来时说的话" },
				}),
			);
		});

		it("控制面补结局的那一刻说话：「正在停止」的标记要等结局写下之后才摘，这句话仍排在后面（不是对一个正在结束的一轮插话）", async () => {
			stopGrace(250);
			// 助手服务收下中止、却不带回结局：到期由控制面补；补结局的写库被拖慢，窗口里说话。
			assistant.strictTurns = false;
			const first = await json<SessionView>(await create("第一件事"));
			const store = cp.current.sessions;
			const real = store.appendTurnEnd.bind(store);
			const writing = gate();
			const released = gate();
			const spy = vi.spyOn(store, "appendTurnEnd").mockImplementation(async (id, body, at) => {
				writing.open();
				await released.opened; // 写库拖在这里，直到测试说完话放行
				return real(id, body, at);
			});
			try {
				const stopping = api.postEmpty(`/sessions/${first.id}/stop`);
				await writing.opened; // 控制面开始补这一轮的结局了，库里还没写下
				const said = await say(first.id, "补结局时说的话");
				expect(said.status).toBe(200);
				expect(assistant.steers).toHaveLength(0);
				expect(await spokenLast(first.id)).toMatchObject({ text: "补结局时说的话", steer: false });
				released.open();
				expect((await stopping).status).toBe(200);
			} finally {
				released.open();
				spy.mockRestore();
			}
			// 补完结局之后这句话开始第 2 轮。
			await eventually(() =>
				expect(assistant.prompts.at(-1)).toMatchObject({
					sessionId: first.id,
					body: { turn: 2, text: "补结局时说的话" },
				}),
			);
		});

		it("停止时撤排着的话没撤成（状态刚变）：按新的状态再来一次，排着的话照样被撤掉，不是照旧往下发中止", async () => {
			stopGrace(5_000);
			// 助手服务收下中止；这一轮的结局由测试在断言做完之后发（不靠假助手服务睡多久再发）。
			assistant.strictTurns = false;
			const first = await json<SessionView>(await create("第一件事"));
			let ended = false;
			const endFirst = () => {
				if (ended) return;
				ended = true;
				assistant.emit(first.id, 1, turnEnd(1, "stopped"));
			};
			const firstStop = api.postEmpty(`/sessions/${first.id}/stop`);
			await eventually(async () => expect(assistant.aborts).toEqual([first.id]));
			expect((await say(first.id, "停止途中的话")).status).toBe(200);
			expect(await view(first.id)).toMatchObject({ status: "running", queue_position: 1 });
			// 第二次停止撤排着的话时，第一次没撤成（这一轮刚好结束、排着的话被开始了之类）：按新的状态再来一次。
			const store = cp.current.sessions;
			const spy = vi
				.spyOn(store, "cancelQueued")
				.mockResolvedValueOnce({ cancelled: false, status: "running" });
			try {
				const secondStop = api.postEmpty(`/sessions/${first.id}/stop`);
				await eventually(() => expect(spy).toHaveBeenCalledTimes(2));
				endFirst(); // 撤的两次都做完了：助手服务带回这一轮的结局，两次停止都能返回
				expect((await secondStop).status).toBe(200);
			} finally {
				endFirst(); // 断言抛错时也让停止结束
				spy.mockRestore();
			}
			expect((await firstStop).status).toBe(200);
			// 排着的话撤掉了：会话回到空闲，没有第 2 轮，时间线上有 queue_cancelled。
			expect(await row(cp, first.id)).toMatchObject({
				status: "idle",
				queued_at: null,
				current_turn: 1,
			});
			expect(
				(await detail(first.id)).events.filter(
					(e) => e.type === "notice" && e.kind === "queue_cancelled",
				),
			).toHaveLength(1);
			expect(assistant.prompts).toHaveLength(1);
		});

		it("等结局先登记再读库：读库的当口这一轮的结局写下了，也被叫醒，不等满期限", async () => {
			stopGrace(GRACE_HELD_MS);
			// 助手服务收下中止，但不带回结局（结局由测试在读库的当口写）。
			assistant.abortReply = () => ({ status: 503, code: "start_failed", message: "没停住" });
			const first = await json<SessionView>(await create("第一件事"));
			const store = cp.current.sessions;
			const real = store.find.bind(store);
			let injected = false;
			const grace = holdGraceTimers();
			// 助手服务收到中止之后的第一次读库就是 `#settled` 的：读到结果之后、返回之前，这一轮的结局写下。
			const spy = vi.spyOn(store, "find").mockImplementation(async (id) => {
				const found = await real(id);
				if (id === first.id && assistant.aborts.length > 0 && !injected) {
					injected = true;
					await store.appendTurnEnd(id, {
						type: "turn_end",
						turn: 1,
						outcome: "stopped",
						reason: "测试在读库的当口写下的结局",
						duration_ms: 1,
					});
				}
				return found;
			});
			try {
				const stopping = api.postEmpty(`/sessions/${first.id}/stop`);
				let returned = false;
				void stopping.then(() => {
					returned = true;
				});
				// 被叫醒、再读一次库看到这一轮结束了：停止就返回。宽限计时被截下来了，返回只能是叫醒带来的；叫醒没登记上的话（先读库、
				// 再登记），这条结局既没读到也没叫醒谁，停止一直等下去。这里的 10 秒只是等的上限（正常几毫秒就返回），不是断言的区间。
				await eventually(
					() => expect(returned, "停止没有在宽限到期之前返回（结局写下时没有叫醒它）").toBe(true),
					10_000,
				);
				expect((await stopping).status).toBe(200);
			} finally {
				grace.release(); // 没返回的（变异下）放走计时，让停止结束
				grace.restore();
				spy.mockRestore();
			}
			const ends = (await detail(first.id)).events.filter((e) => e.type === "turn_end");
			expect(ends).toHaveLength(1);
			expect(ends[0]).toMatchObject({ reason: "测试在读库的当口写下的结局" });
		});
	});

	describe("更早一轮的 prompt 结果未知（回应返回 500），回应晚到（这一轮的收尾和更新的一轮的停止叠在一起）", () => {
		/**
		 * 第 1 轮的 prompt 助手服务收下了、回应被闸门扣着，晚于第 2 轮的开始才放行，放行时回的是 500（收下了、回应出错）：对控制面
		 * 这和回应超时一样是「结果未知」（`promptMayHaveStarted`），先后由闸门定，不靠命令的超时期限和机器快慢。
		 */
		const withSlowPrompt = (
			run: (ctx: { slowApi: ApiClient; slowCp: TestControlPlane }) => Promise<void>,
		) =>
			withPlane({ sessionStopGraceMs: 10_000 }, ({ plane, planeApi }) =>
				run({ slowApi: planeApi, slowCp: plane }),
			);

		/**
		 * 第 1 轮的 prompt 助手服务收下了、回应被扣着（结果未知），这期间第 1 轮结束、用户说话开始了第 2 轮。
		 * 返回会话 ID、还在路上的建会话请求（放行之后是 503）和放行第 1 轮 prompt 回应的 `replyPrompt`。
		 */
		const secondTurnWhileFirstPromptHangs = async (slowApi: ApiClient) => {
			const hold = holdPrompt();
			const creating = slowApi.post("/projects/default/sessions", { text: "第一件事" }, "alice");
			await eventually(() => expect(assistant.prompts).toHaveLength(1));
			hold.afterAccepted();
			const id = assistant.prompts[0]?.sessionId ?? "";
			assistant.emit(id, 1, turnEnd(1));
			await eventually(async () =>
				expect((await json<SessionView>(await slowApi.get(`/sessions/${id}`))).status).toBe("idle"),
			);
			expect(
				(await slowApi.post(`/sessions/${id}/messages`, { text: "第二件事" }, "alice")).status,
			).toBe(200);
			await eventually(() => expect(assistant.prompts.at(-1)?.body).toMatchObject({ turn: 2 }));
			return { id, creating, replyPrompt: hold.replyPrompt };
		};

		it("第 2 轮在停止时，第 1 轮的收尾晚到：它不改第 2 轮「正在停止」的标记（标记只增、只摘自己那一轮），之后说的话仍排在后面", async () => {
			await withSlowPrompt(async ({ slowApi, slowCp }) => {
				// 助手服务不理中止：第 2 轮的结局由测试发。
				assistant.abortReply = () => ({ status: 503, code: "start_failed", message: "没停住" });
				const { id, creating, replyPrompt } = await secondTurnWhileFirstPromptHangs(slowApi);
				const stopping = slowApi.postEmpty(`/sessions/${id}/stop`);
				await eventually(() => expect(assistant.aborts).toEqual([id]));
				// 第 1 轮的 prompt 回应放行（500）：结果未知，控制面把第 1 轮标成正在停止、补发带轮次的中止、等结局（第 1 轮早就结束了，马上有结果）。
				replyPrompt();
				expect((await creating).status).toBe(503);
				await slowCp.current.sessionService.idle();
				expect(assistant.abortRequests.map((a) => a.turn)).toEqual([2, 1]);
				// 第 2 轮仍在停止：这句话排在后面，不是插话。
				const said = await slowApi.post(
					`/sessions/${id}/messages`,
					{ text: "第 2 轮停止途中的话" },
					"alice",
				);
				expect(said.status).toBe(200);
				expect(assistant.steers).toHaveLength(0);
				const spoken = (
					await json<SessionDetailResponse>(await slowApi.get(`/sessions/${id}`))
				).events
					.filter((e) => e.type === "user_message")
					.at(-1);
				expect(spoken).toMatchObject({ text: "第 2 轮停止途中的话", steer: false });
				assistant.abortReply = () => undefined;
				assistant.emit(id, 2, turnEnd(2, "stopped"));
				expect((await stopping).status).toBe(200);
			});
		}, 30_000);

		it("第 2 轮在做（没有停止），第 1 轮的补发中止还在路上：第 1 轮的标记不算第 2 轮正在停止，这时说的话是对第 2 轮的插话", async () => {
			await withSlowPrompt(async ({ slowApi }) => {
				const { id, creating, replyPrompt } = await secondTurnWhileFirstPromptHangs(slowApi);
				// 补发的中止（第 1 轮）的回应被闸门扣着：这期间第 1 轮的标记在，说话的断言做完才放行。
				const abortReplied = gate();
				assistant.abortHold = abortReplied.opened;
				replyPrompt(); // 第 1 轮的 prompt 回应放行（500）：结果未知，控制面补发第 1 轮的中止
				expect((await creating).status).toBe(503);
				await eventually(() =>
					expect(assistant.abortRequests).toEqual([{ sessionId: id, turn: 1 }]),
				);
				const said = await slowApi.post(
					`/sessions/${id}/messages`,
					{ text: "对第 2 轮的插话" },
					"alice",
				);
				expect(said.status).toBe(200);
				expect(assistant.steers.map((s) => [s.body.turn, s.body.text])).toEqual([
					[2, "对第 2 轮的插话"],
				]);
				const spoken = (
					await json<SessionDetailResponse>(await slowApi.get(`/sessions/${id}`))
				).events
					.filter((e) => e.type === "user_message")
					.at(-1);
				expect(spoken).toMatchObject({ steer: true });
				abortReplied.open();
				assistant.emit(id, 2, turnEnd(2));
			});
		}, 30_000);

		it("prompt 结果未知：控制面为留着的插话写提示的当口，这一轮已经标成正在停止——这时说的话排在后面，不是插话", async () => {
			await withSlowPrompt(async ({ slowApi, slowCp }) => {
				const hold = holdPrompt(); // 助手服务收下 prompt、回应被扣着：放行时是 500，结果未知
				const creating = slowApi.post(
					"/projects/default/sessions",
					{ text: "冷启动很慢" },
					"alice",
				);
				await eventually(() => expect(assistant.prompts).toHaveLength(1));
				hold.afterAccepted();
				const id = assistant.prompts[0]?.sessionId ?? "";
				// 回应还没有来：说的话留着（门）。
				expect(
					(await slowApi.post(`/sessions/${id}/messages`, { text: "留着的插话" }, "alice")).status,
				).toBe(200);
				expect(assistant.steers).toHaveLength(0);
				const store = slowCp.current.sessions;
				const real = store.appendSteerDropped.bind(store);
				let writing: () => void = () => {};
				const started = new Promise<void>((resolve) => {
					writing = resolve;
				});
				let release: () => void = () => {};
				const released = new Promise<void>((resolve) => {
					release = resolve;
				});
				let calls = 0;
				const spy = vi.spyOn(store, "appendSteerDropped").mockImplementation(async (...args) => {
					if (++calls === 1) {
						writing();
						await released;
					}
					return real(...args);
				});
				try {
					hold.replyPrompt(); // 回应放行（500）：结果未知
					// 控制面正在为「留着的插话」写没有确认送到的提示（写库被拖在这里，创建请求要等它，不会先返回）；变异下门里的插话
					// 没有被取走、根本没有这一步，创建请求先返回：在这里断言，不等到用例超时。
					await Promise.race([started, creating]);
					expect(calls, "控制面没有为留着的插话写提示（门里的插话没有被取走）").toBe(1);
					const said = await slowApi.post(
						`/sessions/${id}/messages`,
						{ text: "提示写完之前说的话" },
						"alice",
					);
					expect(said.status).toBe(200);
					expect(assistant.steers).toHaveLength(0);
					const spoken = (
						await json<SessionDetailResponse>(await slowApi.get(`/sessions/${id}`))
					).events
						.filter((e) => e.type === "user_message")
						.at(-1);
					expect(spoken).toMatchObject({ text: "提示写完之前说的话", steer: false });
				} finally {
					hold.replyPrompt();
					release();
					spy.mockRestore();
				}
				expect((await creating).status).toBe(503);
				await slowCp.current.sessionService.idle();
			});
		}, 30_000);
	});

	describe("交接：门（#handOvers）", () => {
		it("prompt 的 202 之后转发留着的插话期间新来的插话：排在留着的后面，按说的先后，一句不丢；排空之后新来的直接转发", async () => {
			const first = await idleSession();
			// prompt 的 202 和转发留着的插话时每句的回应都由闸门扣着：窗口开多久由断言做完说了算，不靠睡多久。
			const promptReplied = gate();
			const steerReplied = gate();
			assistant.promptHold = promptReplied.opened;
			assistant.steerHold = steerReplied.opened;
			const handing = say(first.id, "接着做");
			await eventually(() => expect(assistant.prompts).toHaveLength(2));
			expect((await say(first.id, "甲")).status).toBe(200);
			expect((await say(first.id, "乙")).status).toBe(200);
			expect(assistant.steers).toHaveLength(0);
			promptReplied.open(); // 202 放行：控制面开始按先后转发留着的插话，第一句的回应被扣着
			await eventually(() => expect(assistant.steers).toHaveLength(1));
			// 第一句在路上（回应没回来）时又来一句：要排在留着的后面。这句的回应也被扣着，变异下（直接转发）这个请求会卡住，所以不等它返回，
			// 等它的 `user_message` 写下（这时它要么留在门里，要么已经被直接发出去了）。
			const sayingC = say(first.id, "丙");
			await eventually(async () =>
				expect(
					(await detail(first.id)).events.some((e) => e.type === "user_message" && e.text === "丙"),
				).toBe(true),
			);
			steerReplied.open();
			expect((await sayingC).status).toBe(200);
			expect((await handing).status).toBe(200);
			expect(assistant.steers.map((x) => [x.body.turn, x.body.text])).toEqual([
				[2, "甲"],
				[2, "乙"],
				[2, "丙"],
			]);
			assistant.steerHold = undefined;
			expect((await say(first.id, "丁")).status).toBe(200);
			expect(assistant.steers.map((x) => x.body.text)).toEqual(["甲", "乙", "丙", "丁"]);
		});
	});

	describe("交接：没有开始的一轮收尾（#notStarted）", () => {
		/** 拖住第一次写 `steer_dropped`（直到 `release()`），后面的照常写：返回「已经在写第一条」的信号。 */
		const holdFirstDrop = (store: TestControlPlane["current"]["sessions"]) => {
			const real = store.appendSteerDropped.bind(store);
			let dropping: () => void = () => {};
			const writing = new Promise<void>((resolve) => {
				dropping = resolve;
			});
			let release: () => void = () => {};
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			let calls = 0;
			const spy = vi.spyOn(store, "appendSteerDropped").mockImplementation(async (...args) => {
				if (++calls === 1) {
					dropping();
					await released;
				}
				return real(...args);
			});
			return { writing, release, spy };
		};

		it("读登录名出错、这一轮没有开始：控制面为留着的插话写 steer_dropped 的当口，门已经摘了——这时新来的插话直接转发（助手服务回 409，再写一条），不进一个不会有 202 的门", async () => {
			const a = await json<SessionView>(await create("甲", "alice"));
			const b = await json<SessionView>(await create("乙", "bob"));
			const store = cp.current.sessions;
			const realName = store.creatorLoginName.bind(store);
			let reading = false;
			let fail: () => void = () => {};
			const failed = new Promise<void>((resolve) => {
				fail = resolve;
			});
			const nameSpy = vi.spyOn(store, "creatorLoginName").mockImplementation(async (row) => {
				if (row.id !== b.id) return realName(row);
				reading = true;
				await failed;
				throw new Error("连接池里的库连接断了");
			});
			const drop = holdFirstDrop(store);
			try {
				assistant.emit(a.id, 1, turnEnd(1));
				await eventually(() => expect(reading).toBe(true));
				expect((await say(b.id, "插话一", "bob")).status).toBe(200); // 门还在：留着
				fail();
				await drop.writing; // 控制面正在为「插话一」写 steer_dropped，这一轮的结局还没写
				expect((await say(b.id, "插话二", "bob")).status).toBe(200);
				// 门已经摘了：「插话二」直接转发（这一轮没有交给助手服务，它回 409），不是留在一个不会再转发的门里。
				expect(assistant.steers.map((x) => x.body.text)).toEqual(["插话二"]);
				drop.release();
				await eventually(async () => expect((await row(cp, b.id))?.status).toBe("idle"));
			} finally {
				drop.release();
				drop.spy.mockRestore();
				nameSpy.mockRestore();
			}
			const events = (await detail(b.id)).events;
			const steers = events.filter((e) => e.type === "user_message" && e.steer) as Array<{
				message_id: string;
			}>;
			const dropped = events.filter((e) => e.type === "notice" && e.kind === "steer_dropped");
			expect(dropped.map((e) => (e as { message_id: string }).message_id).sort()).toEqual(
				steers.map((e) => e.message_id).sort(),
			);
			expect(events.at(-1)).toMatchObject({ type: "turn_end", turn: 1, outcome: "failed" });
		});
	});

	describe("发言", () => {
		it("读到「在做」之后这一轮刚好结束（读和写之间状态变了）：这句话不当插话，按新的状态（空闲）开始新的一轮", async () => {
			const first = await json<SessionView>(await create("第一件事"));
			assistant.emit(first.id, 1, turnEnd(1));
			await eventually(async () => expect((await row(cp, first.id))?.status).toBe("idle"));
			const store = cp.current.sessions;
			const real = store.find.bind(store);
			let finds = 0;
			// 路由先读一次会话（第 1 次），`say` 自己读的第 2 次读到的是过期的「在做」（库里已经空闲）。
			const spy = vi.spyOn(store, "find").mockImplementation(async (id) => {
				const found = await real(id);
				return id === first.id && ++finds === 2 && found ? { ...found, status: "running" } : found;
			});
			try {
				expect((await say(first.id, "接着做")).status).toBe(200);
			} finally {
				spy.mockRestore();
			}
			expect(assistant.steers).toHaveLength(0);
			expect(assistant.prompts.at(-1)?.body).toMatchObject({ turn: 2, text: "接着做" });
			expect(await spokenLast(first.id)).toMatchObject({ text: "接着做", steer: false });
		});
	});

	describe("排队与暂停", () => {
		it("队首的 prompt 回 503（助手服务起不了新的一轮）：先记暂停、再写失败的结局——这条结局不再触发开始下一个（连开始排队的查询都不做），不是做了才在存储层被暂停挡下", async () => {
			const a = await json<SessionView>(await create("甲", "alice"));
			const b = await json<SessionView>(await create("乙", "bob"));
			const c = await json<SessionView>(await create("丙", "carol"));
			const store = cp.current.sessions;
			const promote = vi.spyOn(store, "promoteNext");
			try {
				let n = 0;
				assistant.promptReply = () =>
					++n === 1 ? { status: 503, code: "process_limit", message: "进程数到了上限" } : undefined;
				assistant.emit(a.id, 1, turnEnd(1));
				await eventually(async () => expect((await row(cp, b.id))?.status).toBe("idle"));
				await cp.current.sessionService.idle();
				expect(assistant.prompts.map((p) => p.sessionId)).toEqual([a.id, b.id]);
				expect((await row(cp, c.id))?.status).toBe("queued");
				// 只有甲的结局触发的那一次开始（开始了乙）；乙失败的结局没有再触发一次。
				expect(promote).toHaveBeenCalledTimes(1);
			} finally {
				promote.mockRestore();
			}
		});

		it("推送排队的位置出错（库连接断了）：不挡住这一轮交给助手服务——会话已经是在做，prompt 必须发出去", async () => {
			const a = await json<SessionView>(await create("甲", "alice"));
			const b = await json<SessionView>(await create("乙", "bob"));
			const announce = vi
				.spyOn(cp.current.sessions, "queueOrder")
				.mockRejectedValue(new Error("库连接断了"));
			try {
				assistant.emit(a.id, 1, turnEnd(1));
				await eventually(() =>
					expect(assistant.prompts.map((p) => p.sessionId)).toEqual([a.id, b.id]),
				);
				expect((await row(cp, b.id))?.status).toBe("running");
			} finally {
				announce.mockRestore();
			}
		});
	});

	describe("关闭（#closing）", () => {
		it("助手没有配置时，关闭中的停止不补结局：没有谁会带回这一轮的结局时停止本来马上补，控制面已经在关闭的话不补（重启之后由兜底结束）", async () => {
			const bare = await startTestControlPlane();
			try {
				const id = await seedSession(bare.database.url, {
					status: "running",
					events: [
						{
							type: "user_message",
							message_id: "5d1c0a7e-3b2f-4c68-9a41-000000000001",
							text: "做点什么",
							steer: false,
							author: "alice",
							author_user_id: null,
						},
						{ type: "turn_started", turn: 1 },
					],
				});
				const store = bare.current.sessions;
				const found = await store.find(id);
				if (!found) throw new Error("会话不在");
				const service = bare.current.sessionService;
				const ended = vi.spyOn(store, "appendTurnEnd");
				await service.close();
				expect((await service.stop(found)).ok).toBe(true);
				expect(ended).not.toHaveBeenCalled();
			} finally {
				await bare.close();
			}
		}, 30_000);

		it("关闭之后一轮结束：结局触发的开始一进来就看到在关闭，什么也不查不发（不查排队的、不发 prompt）", async () => {
			await withPlane({}, async ({ plane, planeApi }) => {
				const a = await json<SessionView>(
					await planeApi.post("/projects/default/sessions", { text: "甲" }, "alice"),
				);
				(plane.clock as ManualClock).advance(1_000);
				await planeApi.post("/projects/default/sessions", { text: "乙" }, "bob");
				const store = plane.current.sessions;
				const service = plane.current.sessionService;
				await service.close();
				const queued = vi.spyOn(store, "queued");
				try {
					assistant.emit(a.id, 1, turnEnd(1));
					await eventually(async () => expect((await row(plane, a.id))?.status).toBe("idle"));
					await service.idle();
					expect(queued).not.toHaveBeenCalled();
					expect(assistant.prompts.map((p) => p.sessionId)).toEqual([a.id]);
				} finally {
					queued.mockRestore();
				}
			});
		}, 30_000);

		it("关闭时 prompt 的回应才返回 500（结果未知）：不标成补发中止、等结局的后台——助手服务不会收到补发的中止，库里什么也不写", async () => {
			await withPlane({ sessionStopGraceMs: 10_000 }, async ({ plane, planeApi }) => {
				const hold = holdPrompt();
				const creating = planeApi.post(
					"/projects/default/sessions",
					{ text: "冷启动很慢" },
					"alice",
				);
				await eventually(() => expect(assistant.prompts).toHaveLength(1));
				hold.afterAccepted();
				await plane.current.sessionService.close();
				// 回应放行（500）：结果未知；控制面在关闭，不补发中止。
				hold.replyPrompt();
				expect((await creating).status).toBe(503);
				// 屏障：补发中止是 `#later` 起的后台任务，在 `#handOver` 回 503 之前就已登记；`idle()` 等它做完（它的中止请求也发完了），
				// 之后再断言没有中止发出去。
				await plane.current.sessionService.idle();
				expect(assistant.abortAttempts).toBe(0);
			});
		}, 30_000);

		it("控制面补结局的写库进行中关闭：补完之后不再删会话（afterFailure 看到在关闭就不动库，连接池马上关了）", async () => {
			await withPlane(
				{ assistantCommandTimeoutMs: 400, sessionStopGraceMs: 300 },
				async ({ plane, planeApi }) => {
					assistant.promptDelayMs = 3_000; // 结果未知：补发中止、等结局
					assistant.abortReply = () => ({ status: 503, code: "start_failed", message: "没停住" });
					const store = plane.current.sessions;
					const realEnd = store.appendTurnEnd.bind(store);
					const writing = gate();
					const released = gate();
					const end = vi.spyOn(store, "appendTurnEnd").mockImplementation(async (...args) => {
						writing.open();
						await released.opened; // 写库拖在这里，直到关闭生效之后放行
						return realEnd(...args);
					});
					const deleted = vi.spyOn(store, "deleteUntouched");
					try {
						const creating = planeApi.post(
							"/projects/default/sessions",
							{ text: "冷启动很慢" },
							"alice",
						);
						await eventually(() => expect(assistant.prompts).toHaveLength(1));
						assistant.promptDelayMs = 0;
						await writing.opened; // 等到期，控制面开始补结局，写库被拖住
						const closing = plane.current.sessionService.close(); // 关闭同步地生效（`#closing`），写库还没完成
						released.open(); // 补结局的写库这才完成：之后的 `afterFailure` 要看到在关闭
						await closing;
						expect((await creating).status).toBe(503);
						await plane.current.sessionService.idle();
						expect(deleted).not.toHaveBeenCalled();
					} finally {
						released.open();
						end.mockRestore();
						deleted.mockRestore();
					}
				},
			);
		}, 30_000);

		it("正在结束的会话、交接的最后一次检查时控制面在关闭：不补 stopped 的结局（连接池马上关了）", async () => {
			await withPlane({ sessionStopGraceMs: 10_000 }, async ({ plane, planeApi }) => {
				const a = await json<SessionView>(
					await planeApi.post("/projects/default/sessions", { text: "甲" }, "alice"),
				);
				(plane.clock as ManualClock).advance(1_000);
				const b = await json<SessionView>(
					await planeApi.post("/projects/default/sessions", { text: "乙" }, "bob"),
				);
				const store = plane.current.sessions;
				const service = plane.current.sessionService;
				// 乙开始之后、读登录名慢（准备阶段）；结束乙的中止回应也慢，结束一直在进行。
				const realName = store.creatorLoginName.bind(store);
				let reading = false;
				let release: () => void = () => {};
				const released = new Promise<void>((resolve) => {
					release = resolve;
				});
				const nameSpy = vi.spyOn(store, "creatorLoginName").mockImplementation(async (found) => {
					if (found.id === b.id) {
						reading = true;
						await released;
					}
					return realName(found);
				});
				const abortReplied = gate();
				assistant.abortHold = abortReplied.opened; // 结束乙的中止回应被扣着，结束一直在进行，直到断言做完
				const ended = vi.spyOn(store, "appendTurnEnd");
				try {
					assistant.emit(a.id, 1, turnEnd(1));
					await eventually(() => expect(reading).toBe(true));
					const bRow = await store.find(b.id);
					if (!bRow) throw new Error("会话不在");
					const ending = service.end(bRow, actor);
					await eventually(() => expect(assistant.abortAttempts).toBe(1));
					await service.close();
					release(); // 读到登录名：交接的最后一次检查看到「正在结束」，控制面在关闭
					await service.idle();
					expect(ended).not.toHaveBeenCalled();
					expect(assistant.prompts.map((p) => p.sessionId)).toEqual([a.id]);
					abortReplied.open();
					await ending;
				} finally {
					abortReplied.open();
					release();
					ended.mockRestore();
					nameSpy.mockRestore();
				}
			});
		}, 30_000);
	});

	describe("结束", () => {
		it("开始排队的会话：挑出队首、排到它的链上等的时候，它被记成正在结束——存储层在链上再看一次，不开始它（排着的话照样被撤掉，没有开始过）", async () => {
			const a = await json<SessionView>(await create("甲", "alice"));
			const b = await json<SessionView>(await create("乙", "bob"));
			const store = cp.current.sessions;
			const service = cp.current.sessionService;
			const feed = (
				store as unknown as {
					eventFeed: { serial<T>(id: string, run: () => Promise<T>): Promise<T> };
				}
			).eventFeed;
			// 拖住乙的链：开始乙的那一步挑出了乙，排在链上等。
			let open: () => void = () => {};
			const blocked = new Promise<void>((resolve) => {
				open = resolve;
			});
			const holding = feed.serial(b.id, () => blocked);
			const promote = vi.spyOn(store, "promoteNext");
			const chained = vi.spyOn(feed, "serial");
			try {
				assistant.emit(a.id, 1, turnEnd(1));
				await eventually(() => expect(promote).toHaveBeenCalled());
				// 屏障：开始乙的那一步挑出乙之后才排到乙的链上（`feed.serial(乙)`，上面拖住链的那次在 spy 之前，不算）；它排上了才有
				// 「链上再看一次」，这时再记「正在结束」。
				await eventually(() =>
					expect(chained.mock.calls.filter(([id]) => id === b.id)).toHaveLength(1),
				);
				const bRow = await store.find(b.id);
				if (!bRow) throw new Error("会话不在");
				const ending = service.end(bRow, actor); // 记上「正在结束」；撤乙排着的话也排在乙的链上
				open();
				expect((await ending).ok).toBe(true);
				await holding;
				await service.idle();
			} finally {
				open();
				chained.mockRestore();
				promote.mockRestore();
			}
			expect((await row(cp, b.id))?.status).toBe("ended");
			expect((await detail(b.id)).events.map((e) => e.type)).toEqual([
				"user_message",
				"notice",
				"session_ended",
			]);
			expect(assistant.prompts.map((p) => p.sessionId)).toEqual([a.id]);
		});

		it("同一个 tick 里调两次 end()：只有一次结束在进行（读 #endings 和记上它之间没有 await）：中止一次、session_ended 一条、end 命令一次", async () => {
			stopGrace(5_000);
			assistant.stopSettleMs = 300;
			const first = await json<SessionView>(await create("第一件事"));
			const store = cp.current.sessions;
			const current = await store.find(first.id);
			if (!current) throw new Error("会话不在");
			const service = cp.current.sessionService;
			const ended = vi.spyOn(store, "end");
			try {
				const results = await Promise.all([
					service.end(current, actor),
					service.end(current, actor),
				]);
				expect(results.map((r) => r.ok)).toEqual([true, true]);
				expect(ended).toHaveBeenCalledTimes(1);
			} finally {
				ended.mockRestore();
			}
			expect(assistant.aborts).toEqual([first.id]);
			expect(assistant.ends).toEqual([first.id]);
			const events: PersistedSessionEvent[] = (await detail(first.id)).events;
			expect(events.filter((e) => e.type === "session_ended")).toHaveLength(1);
		});
	});
});
