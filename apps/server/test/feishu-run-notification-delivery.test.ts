// 运行通知的投递和出错处理（#232、#533、#714、#501）：为通知做的事出错不拦住运行结束，
// 运行详情里的投递状态（排队中、失败、已丢弃、跟随保留期清理），设置里的机器人不是本项目登记的
// 保存和预检时提醒，以及控制面重启后消息接着投递、不漏发不重复。
// 触发条件和卡片内容在 feishu-run-notification.test.ts；失败原因和出错位置在
// feishu-run-notification-reasons.test.ts（#1026）。
import { inspect } from "node:util";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { discardNote } from "../src/feishu/discards.js";
import { readNodeError } from "../src/runs/run-read.js";
import type { RunView } from "./support/api-client.js";
import { actAs } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { ErrorKind, FakeAgent, TaskStatus } from "./support/fake-agent.js";
import type { Card } from "./support/feishu-run-notification-harness.js";
import {
	agent,
	api,
	cards,
	clock,
	closeRunNotification,
	cp,
	expectBotSplit,
	failureOf,
	feishu,
	notification,
	onlyCard,
	PUBLIC_URL,
	runEnding,
	scenario,
	single,
	start,
	status,
	TOKEN,
} from "./support/feishu-run-notification-harness.js";

// 运行通知不再读关注项（#446）：把 resolveRunFocus 换成对真实实现包一层的 vi.fn，数它被调用了几次。
// 控制面里所有调用 resolveRunFocus 的地方（关注项接口、控制台）读到的都是这一份，真实实现照常执行。
vi.mock("../src/focus/run-focus.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/focus/run-focus.js")>();
	return { ...actual, resolveRunFocus: vi.fn(actual.resolveRunFocus) };
});

// 读第一个失败节点的失败原因出错时，运行照常结束（#533 审查）：把 readNodeError 换成对真实实现包一层的 vi.fn，
// 个别用例让它抛错。控制面里读运行的其他地方不用它。
vi.mock("../src/runs/run-read.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/runs/run-read.js")>();
	return { ...actual, readNodeError: vi.fn(actual.readNodeError) };
});

describe("运行通知", () => {
	beforeEach(() => start());
	afterEach(closeRunNotification);

	describe("为通知做的事出错不拦住运行结束", () => {
		let errors: MockInstance<typeof console.error>;

		// 控制面的日志默认关着：这一组要看到「记了一条日志」，所以换一个开着日志的控制面。
		beforeEach(async () => {
			await agent.disconnect();
			await feishu.close();
			await cp.close();
			await start({ publicHttpUrl: PUBLIC_URL, logger: true });
			errors = vi.spyOn(console, "error").mockImplementation(() => {});
		});
		afterEach(async () => {
			errors.mockRestore();
			// 换回真实的实现（用例里换成了会出错的）。
			const actual =
				await vi.importActual<typeof import("../src/runs/run-read.js")>("../src/runs/run-read.js");
			vi.mocked(readNodeError).mockReset().mockImplementation(actual.readNodeError);
		});

		/** 运行结束后：运行是失败、Agent 还连着能接新任务、没有发卡片、运行详情里没有运行通知；控制面日志里有这条错误。 */
		async function expectRunEndedAndNothingSent(runId: string, reason: RegExp) {
			expect((await api.run(runId)).run_notification).toBeNull();
			expect(agent.ended).toBe(false);
			const online = await api.get("/projects/default/agents");
			expect(await online.text()).toContain('"status":"online"');
			expect(feishu.requests).toHaveLength(0);
			const logged = errors.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
			expect(logged).toMatch(/run notification/);
			expect(logged).toMatch(reason);
		}

		/**
		 * 控制面日志里没有这次出错的查询的参数：数据库错误（drizzle 的查询错误）带着语句的参数（`params`），
		 * 通知入队的事务里写的是消息的内容、机器人名和运行 ID，原样打印会把它们带进日志（PR #555 的复审）。
		 * 看的是传给 `console.error` 的错误对象的全部内容（`inspect` 会列出它的属性），不是只看一行文字；
		 * `runId` 在这次查询的参数里，说明文字里的运行 ID 是控制面自己写的，不在错误对象里。
		 */
		function expectNoQueryParamsInLog(runId: string) {
			const errorObjects = errors.mock.calls
				.flat()
				.filter((arg) => typeof arg !== "string")
				.map((arg) => inspect(arg, { depth: 10 }))
				.join("\n");
			// 对照：错误确实记了，记的是 SQL。
			expect(errorObjects).toMatch(/Failed query/);
			expect(errorObjects).not.toContain(runId);
			expect(errorObjects).not.toMatch(/params/);
		}

		/** 库里直接写进一个接口写不进去的触发条件（先去掉约束；迁移加的约束让数据库自己也拒绝，见迁移测试）。 */
		async function writeTrigger(scenarioId: string, trigger: string) {
			const client = new pg.Client({ connectionString: cp.database.url });
			await client.connect();
			try {
				await client.query(
					"alter table orchestrations drop constraint if exists orchestrations_run_notify_trigger",
				);
				await client.query("update orchestrations set run_notify_trigger = $1 where id = $2", [
					trigger,
					scenarioId,
				]);
			} finally {
				await client.end();
			}
		}

		it("库里是不认识的触发条件：运行照常以失败结束，Agent 没有被断开，不发通知，控制面记一条错误", async () => {
			const id = await scenario(single());
			await writeTrigger(id, "always");

			const runId = await runEnding(id, "failed");

			await expectRunEndedAndNothingSent(runId, /always/);
			// 之后的运行照常：改回认识的值，通知又能发出去。
			await notification(id, { trigger: "failed" });
			const next = await runEnding(id, "failed");
			await eventually(() => expect(feishu.requests).toHaveLength(1));
			expect((await api.run(next)).run_notification).toMatchObject({ bot: "ops" });
		});

		it("读第一个失败的节点时数据库报错（会让整个事务作废的那种）：运行照常以失败结束，不发通知，下一次通知照常", async () => {
			const id = await scenario(single());
			// 持续出错（不是只错一次）：运行结束的事务如果被这个错误作废，会被重做，只错一次就看不出来了。
			vi.mocked(readNodeError).mockImplementation(async (db) => {
				await db.execute(sql`select 1 / 0`);
				throw new Error("不会到这里");
			});

			const runId = await runEnding(id, "failed");

			await expectRunEndedAndNothingSent(runId, /Failed query: select 1 \/ 0/);
			// 出错之后事务还能继续用：同一个运行结束的事务里，运行的最终状态已经提交（上面断言了），
			// 之后读到真实实现时，下一次运行的通知照常发出。
			const actual =
				await vi.importActual<typeof import("../src/runs/run-read.js")>("../src/runs/run-read.js");
			vi.mocked(readNodeError).mockImplementation(actual.readNodeError);
			const next = await runEnding(id, "failed");
			const card = await onlyCard();
			expect(failureOf(card)?.content).toBe("**失败的节点**：主链：a\n**失败原因**：boom");
			expect((await api.run(next)).run_notification).toMatchObject({ bot: "ops" });
		});

		it("读第一个失败的节点时抛出普通的错误：同样不发、运行照常结束", async () => {
			const id = await scenario(single());
			vi.mocked(readNodeError).mockRejectedValue(new Error("读不出来"));

			const runId = await runEnding(id, "failed");

			await expectRunEndedAndNothingSent(runId, /读不出来/);
		});

		// 保存点里写到一半出错：入队和运行上的记录是同一个保存点里的两次写入，一起回滚。用数据库触发器让其中一次写入失败
		// （应用代码里没有别的办法让「语句本身合法、写入却失败」）。
		it.each([
			[
				"runs",
				"update",
				"if new.notification_bot is not null and old.notification_bot is null then raise exception 'probe: write to runs fails'; end if;",
				/Failed query: update "runs"/,
			],
			[
				"feishu_messages",
				"insert",
				"raise exception 'probe: insert into feishu_messages fails';",
				/Failed query: insert into "feishu_messages"/,
			],
		] as const)("保存点里写到一半出错（%s 上的触发器抛错）：入队和运行上的记录一起回滚，运行照常结束，下一次通知照常", async (table, event, body, failed) => {
			const id = await scenario(single());
			const fn = `probe_fail_${table}`;
			const client = new pg.Client({ connectionString: cp.database.url });
			await client.connect();
			try {
				await client.query(
					`create function ${fn}() returns trigger language plpgsql as $$ begin ${body} return new; end $$`,
				);
				await client.query(
					`create trigger ${fn} before ${event} on ${table} for each row execute function ${fn}()`,
				);

				const runId = await runEnding(id, "failed");
				expectNoQueryParamsInLog(runId);

				// 回滚的是保存点里的全部：发送队列里没有这个运行的消息，运行上没有记「发给哪个机器人」，也没有「未发送」。
				const messages = await client.query(
					"select count(*)::int as n from feishu_messages where run_id = $1",
					[runId],
				);
				expect(messages.rows[0]?.n).toBe(0);
				const run = await client.query(
					"select status, notification_bot, notification_not_sent from runs where id = $1",
					[runId],
				);
				expect(run.rows[0]).toMatchObject({
					status: "failed",
					notification_bot: null,
					notification_not_sent: null,
				});
				await expectRunEndedAndNothingSent(runId, failed);

				// 触发器拿掉之后，下一次运行的通知照常发出。
				await client.query(`drop trigger ${fn} on ${table}`);
				const next = await runEnding(id, "failed");
				await onlyCard();
				expect((await api.run(next)).run_notification).toMatchObject({ bot: "ops" });
			} finally {
				await client.query(`drop trigger if exists ${fn} on ${table}`);
				await client.query(`drop function if exists ${fn}()`);
				await client.end();
			}
		});

		// 连接断了（不是通知自己的错）：保存点接不住，整个事务都没了。这时不能再记一条「这次不发」：它不是真的——
		// 运行结束的事务没有提交，Agent 的流被关，它重连重发结果，运行才结束，卡片才发出。错误照原样往外抛给已有的处理。
		it("连接在保存点里断开：错误往外抛，不记「这次不发」；Agent 重连重发结果之后运行结束、卡片发出一张", async () => {
			const id = await scenario(single());
			const actual =
				await vi.importActual<typeof import("../src/runs/run-read.js")>("../src/runs/run-read.js");
			let calls = 0;
			vi.mocked(readNodeError).mockImplementation(async (db, input) => {
				calls++;
				if (calls === 1) {
					// 被终止的连接，pg 会在这个连接上触发 error 事件；连接池只在连接空闲时接这个事件，借出去的连接上没有监听者，
					// 事件就成了未捕获的异常（这和通知无关，是 pg 的行为）：测试自己接住它。
					const session = (db as unknown as { session?: { client?: pg.PoolClient } }).session;
					session?.client?.on("error", () => {});
					await db.execute(sql`select pg_terminate_backend(pg_backend_pid())`);
				}
				return actual.readNodeError(db, input);
			});
			const runId = await api.triggerOk(id);
			const assigned = await agent.nextAssign();
			await agent.fail(assigned, "boom").catch(() => {});
			expect(errors.mock.calls.map((call) => call.map(String).join(" ")).join("\n")).not.toMatch(
				/run notification: not sent/,
			);

			// 重连，带上手上的任务，重发结果：这一次的事务正常提交。
			const again = await FakeAgent.connect(cp.grpcUrl, {
				name: "agent-a",
				slots: 4,
				runningTasks: [{ taskId: assigned.taskId, attempt: assigned.attempt, started: true }],
			});
			try {
				await again.report({
					taskId: assigned.taskId,
					attempt: assigned.attempt,
					status: TaskStatus.FAILED,
					error: { kind: ErrorKind.NODE_ERROR, message: "boom", location: "" },
				});
				await status(runId, "failed");
				await onlyCard();
				expect((await api.run(runId)).run_notification).toMatchObject({ bot: "ops" });
			} finally {
				await again.disconnect();
			}
		});

		it("取消的运行同样：通知出错不影响运行记为已取消", async () => {
			const id = await scenario(single(), { trigger: "failed_or_cancelled" });
			await writeTrigger(id, "always");

			const runId = await runEnding(id, "cancelled");

			await expectRunEndedAndNothingSent(runId, /always/);
		});
	});

	describe("运行详情里的状态", () => {
		const settled = async (runId: string): Promise<RunView["run_notification"]> =>
			(await api.run(runId)).run_notification;

		it("丢弃的两种原因（机器人已删除、积压过多）都拆得出机器人名称", () => {
			const bot = "甲」飞书机器人「乙";
			expectBotSplit(discardNote("bot_removed", bot), bot);
			expectBotSplit(discardNote("backlog", bot), bot);
		});

		it("运行结束时消息已经在队列里：飞书不响应时是排队中", async () => {
			feishu.reply({ hang: true });
			const id = await scenario(single());
			const runId = await runEnding(id, "failed");

			await eventually(() => expect(feishu.requests).toHaveLength(1));
			expect(await settled(runId)).toEqual({ status: "queued", bot: "ops", reason: null });
		});

		it("投递失败：运行通知是失败并写明原因，运行的结果不变", async () => {
			feishu.reply({ code: 19024 });
			const id = await scenario(single(), { trigger: "failed_or_cancelled" });
			const runId = await runEnding(id, "failed");

			await eventually(async () => expect((await settled(runId))?.status).toBe("failed"));
			const state = await settled(runId);
			expect(state?.reason).toContain("关键词");
			expect(state?.reason).not.toContain(TOKEN);
			expectBotSplit(state?.reason, "ops");
			expect((await api.run(runId)).status).toBe("failed");
		});

		it("机器人在消息投递之前被删除：已丢弃", async () => {
			feishu.reply({ hang: true });
			const id = await scenario(single());
			const runId = await runEnding(id, "failed");
			await eventually(() => expect(feishu.requests).toHaveLength(1));
			const removed = await cp.fetch("/projects/default/feishu-bots/ops", {
				method: "DELETE",
				headers: { ...actAs("tester") },
			});
			expect(removed.status).toBe(204);

			await cp.restart();

			await eventually(async () => expect((await settled(runId))?.status).toBe("discarded"));
			expect((await settled(runId))?.reason).toContain("已被删除");
			expectBotSplit((await settled(runId))?.reason, "ops");
		});

		it("投递记录跟随运行的保留期：清理之后运行详情里不再有运行通知，运行本身还在", async () => {
			const id = await scenario(single(), { trigger: "failed_or_cancelled" });
			const runId = await runEnding(id, "failed");
			await eventually(async () => expect((await settled(runId))?.status).toBe("delivered"));

			clock.advance(31 * 24 * 3600 * 1000);

			await eventually(async () => expect((await settled(runId)) ?? null).toBeNull());
			expect((await api.run(runId)).status).toBe("failed");
		});

		it("机器人在运行结束时已经不存在：触发不被拦截，运行详情里是「未发送：机器人已删除」", async () => {
			await api.createFeishuBot("gone", feishu.webhookUrl("gone-token"));
			const id = await scenario(single(), { bot: "gone", trigger: "failed_or_cancelled" });
			const removed = await cp.fetch("/projects/default/feishu-bots/gone", {
				method: "DELETE",
				headers: { ...actAs("tester") },
			});
			expect(removed.status).toBe(204);

			const runId = await runEnding(id, "failed");

			expect(await settled(runId)).toEqual({
				status: "not_sent",
				bot: "gone",
				reason: "机器人已删除",
			});
			expect((await api.run(runId)).status).toBe("failed");
			expect(feishu.requests).toHaveLength(0);
		});
	});

	describe("设置里的机器人不是本项目登记的：保存和预检时提醒，不阻断触发（#501）", () => {
		const warn = (bot: string) => [
			{
				code: "run_notification_bot_not_registered",
				message: `运行通知要发给的飞书机器人「${bot}」还没有登记或已被删除：运行结束时不会发送，运行照常`,
			},
		];
		const save = async (id: string, settings: Record<string, unknown>) => {
			const res = await api.patch(`/orchestrations/${id}`, { run_notification: settings });
			expect(res.status).toBe(200);
			return ((await res.json()) as { warnings: unknown[] }).warnings;
		};

		it("保存设置的响应带警告：没登记过的、别的项目的机器人一样写；本项目的、关闭通知、只改别的项时没有", async () => {
			const id = await api.orchestrationWith(single(), "订单压测");
			expect(await save(id, { bot: "ghost" })).toEqual(warn("ghost"));
			expect(await save(id, { title: "夜间" })).toEqual(warn("ghost"));

			// 项目 alpha 和它里面的机器人按接口建：同一个名字在别的项目里登记时，本项目的场景看不到。
			const created = await api.post("/projects", { id: "alpha", display_name: "项目乙" });
			expect(created.status, await created.clone().text()).toBe(201);
			const bot = await api.post("/projects/alpha/feishu-bots", {
				name: "ops-alpha",
				webhook_url: feishu.webhookUrl("tok-alpha"),
			});
			expect(bot.status, await bot.clone().text()).toBe(201);
			expect(await save(id, { bot: "ops-alpha" })).toEqual(warn("ops-alpha"));

			expect(await save(id, { bot: "ops" })).toEqual([]);
			expect(await save(id, { bot: null })).toEqual([]);
		});

		it("预检里是警告，不在不能触发的原因里；触发照常，运行结束时记「未发送」", async () => {
			const id = await scenario(single(), { bot: "ghost", trigger: "failed_or_cancelled" });
			const preflight = (await (await api.get(`/orchestrations/${id}/preflight`)).json()) as {
				problems: unknown[];
				warnings: unknown[];
			};
			expect(preflight.problems).toEqual([]);
			expect(preflight.warnings).toEqual(warn("ghost"));
			expectBotSplit((preflight.warnings as { message: string }[])[0]?.message, "ghost");

			const runId = await runEnding(id, "failed");
			expect((await api.run(runId)).run_notification).toEqual({
				status: "not_sent",
				bot: "ghost",
				reason: "机器人已删除",
			});
		});
	});

	describe("控制面重启", () => {
		it("运行结束后马上重启：消息接着投递，只有这一张卡片，不漏发也不重复发", async () => {
			feishu.reply({ hang: true });
			const id = await scenario(single());
			const runId = await runEnding(id, "failed");
			await eventually(() => expect(feishu.requests).toHaveLength(1));

			await cp.restart();

			// 被中断的那次请求不记结果，重启后同一张卡片再发一次并送达。
			await eventually(() => expect(feishu.requests).toHaveLength(2));
			await eventually(async () =>
				expect((await api.run(runId)).run_notification).toMatchObject({ status: "delivered" }),
			);
			expect(feishu.requests[1]?.body).toBe(feishu.requests[0]?.body);

			// 再重启一次：已送达的不会再发，重启时也不会为已经结束的运行补发。
			// 随后另一个运行的卡片到达时，前面只有这两次请求。（重启断开了假 Agent 的连接，另连一个。）
			await cp.restart();
			const second = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
			try {
				const other = await scenario(single(), {}, "另一个");
				await api.triggerOk(other);
				await second.fail(await second.nextAssign(), "boom");
				await eventually(() => expect(feishu.requests).toHaveLength(3));
				expect((cards()[2] as Card).card.header.title.content).toBe("另一个");
			} finally {
				await second.disconnect();
			}
		});
	});
});
