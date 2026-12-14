// 控制面拒收一条任务结果时的两种去向（#1231）：永久拒绝回 Nack，暂时性的照原路让 Agent 重连重发。
// HTTP API + 讲真实 gRPC 的假 Agent + 真实 PostgreSQL；写库失败用测试库里的触发器制造。
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent, TaskStatus } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 入口节点 + 一个 stub/echo 包节点。 */
const single = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "stub", node: "echo" },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
};

describe("控制面拒收一条任务结果（#1231）", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let db: pg.Client;
	let agent: FakeAgent;

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 }, { clock: cp.clock });
	});
	afterEach(async () => {
		await db.end();
		await agent.disconnect();
		await cp.close();
	});

	/** 在测试库里装一个触发器：`when` 成立的 `tasks` 更新以 `code` 失败（默认 P0001，触发器自己的报错）。 */
	const rejectTaskUpdates = async (when: string, code?: string) => {
		const raise = code
			? `raise exception 'injected write failure' using errcode = '${code}'`
			: "raise exception 'injected write failure'";
		await db.query(`
			create or replace function sfly_test_reject() returns trigger language plpgsql as $$
			begin
				${raise};
			end $$;
			create trigger sfly_test_reject before update on tasks
				for each row when (${when}) execute function sfly_test_reject();`);
	};

	const nacks = () => agent.received.flatMap((m) => (m.body.case === "nack" ? [m.body.value] : []));
	const acked = (taskId: string) =>
		agent.received.some((m) => m.body.case === "ack" && m.body.value.taskId === taskId);

	/** 派一个任务，返回它的（任务 ID, 尝试）。 */
	const assigned = async () => {
		const runId = await api.triggerOk(await api.orchestrationWith(single));
		const task = await agent.nextAssign();
		return { runId, task };
	};

	it("保存结果和记失败都写不进数据库（永久）：回 Nack、不回 Ack，流不断开，原因写明", async () => {
		const { runId, task } = await assigned();
		await rejectTaskUpdates(`new.id = '${task.taskId}'`);
		agent.send({
			case: "result",
			value: {
				taskId: task.taskId,
				attempt: task.attempt,
				status: TaskStatus.SUCCESS,
				outputsJson: JSON.stringify({ v: 1 }),
			},
		});

		await eventually(() => expect(nacks()).toHaveLength(1));
		const [nack] = nacks();
		expect(nack).toMatchObject({ taskId: task.taskId, attempt: task.attempt });
		expect(nack?.reason).toContain("injected write failure");
		// 没有 Ack：后一条消息照常处理（流没被关掉）。
		expect(acked(task.taskId)).toBe(false);
		await agent.sync();
		expect(agent.ended).toBe(false);
		// 这次尝试没能记成失败：任务仍在运行，按心跳里少了它判 agent_lost、照重试配置重跑。
		expect((await api.node(runId, "a")).status).toBe("running");
	});

	it("保存结果写不进数据库、记失败写得进（#207）：回 Ack、不回 Nack", async () => {
		const { runId, task } = await assigned();
		await rejectTaskUpdates("new.outputs ? 'poison'");
		await agent.succeed(task, { poison: 1 });

		expect(acked(task.taskId)).toBe(true);
		expect(nacks()).toEqual([]);
		const node = await api.node(runId, "a");
		expect(node.status).toBe("failed");
		expect(node.error?.kind).toBe("node_error");
		expect(node.error?.message).toContain("injected write failure");
	});

	it("暂时性的失败（争用）：不回 Nack、不回 Ack，关掉这条流，由 Agent 重连后重发", async () => {
		const { task } = await assigned();
		await rejectTaskUpdates(`new.id = '${task.taskId}'`, "40001");
		agent.send({
			case: "result",
			value: {
				taskId: task.taskId,
				attempt: task.attempt,
				status: TaskStatus.SUCCESS,
				outputsJson: JSON.stringify({ v: 1 }),
			},
		});

		await eventually(() => expect(agent.ended).toBe(true));
		expect(nacks()).toEqual([]);
		expect(acked(task.taskId)).toBe(false);
	});

	it("保存失败是永久、记失败是暂时（数据库繁忙）：按暂时处理——不回 Nack、关流重发，不丢这条结果", async () => {
		// 保存结果的那条更新（status = success）永久失败，紧接着记失败的那条（status = failed）因为数据库
		// 连接数满（53300）暂时失败。判据是后者：结果是有效的，重发还有机会，不能 Nack 丢掉（#1231 审阅）。
		const { task } = await assigned();
		await db.query(`
			create or replace function sfly_test_reject() returns trigger language plpgsql as $$
			begin
				if new.status = 'success' then
					raise exception 'injected write failure';
				end if;
				raise exception 'too many connections' using errcode = '53300';
			end $$;
			create trigger sfly_test_reject before update on tasks
				for each row when (new.id = '${task.taskId}' and new.status in ('success', 'failed'))
				execute function sfly_test_reject();`);
		agent.send({
			case: "result",
			value: {
				taskId: task.taskId,
				attempt: task.attempt,
				status: TaskStatus.SUCCESS,
				outputsJson: JSON.stringify({ v: 1 }),
			},
		});

		await eventually(() => expect(agent.ended).toBe(true));
		expect(nacks()).toEqual([]);
		expect(acked(task.taskId)).toBe(false);
	});

	it("保存结果本身暂时失败（数据库连接数满）：关流重发，不把它记成 node_error", async () => {
		// 结果有效，只是这次写库碰上 53300：记成 node_error 的话默认 retries = 0，运行就停在这里，
		// 一条本来能保存的结果丢了（#1231 审阅）。应当不回 Ack、关流，由 Agent 重连后重发。
		const { runId, task } = await assigned();
		await rejectTaskUpdates(`new.id = '${task.taskId}' and new.status = 'success'`, "53300");
		agent.send({
			case: "result",
			value: {
				taskId: task.taskId,
				attempt: task.attempt,
				status: TaskStatus.SUCCESS,
				outputsJson: JSON.stringify({ v: 1 }),
			},
		});

		await eventually(() => expect(agent.ended).toBe(true));
		expect(nacks()).toEqual([]);
		expect(acked(task.taskId)).toBe(false);
		// 没有记成失败：任务仍在运行，等它重连重发、或者按 heartbeat 少了它判 agent_lost。
		expect((await api.node(runId, "a")).status).toBe("running");
	});

	it("回 Nack 之后的那次心跳把这条尝试记成离手（released_at）", async () => {
		const { task } = await assigned();
		await rejectTaskUpdates(`new.id = '${task.taskId}'`);
		agent.send({
			case: "result",
			value: {
				taskId: task.taskId,
				attempt: task.attempt,
				status: TaskStatus.SUCCESS,
				outputsJson: JSON.stringify({ v: 1 }),
			},
		});
		await eventually(() => expect(nacks()).toHaveLength(1));
		// Nack 的那一刻数据库写不进去：这条尝试还没记成离手。
		const released = () =>
			db
				.query<{ released_at: Date | null }>("select released_at from tasks where id = $1", [
					task.taskId,
				])
				.then(({ rows }) => rows[0]?.released_at);
		expect(await released()).toBeNull();

		// 放掉触发器，下一次心跳（不再上报这个任务）再记。
		await db.query("drop trigger sfly_test_reject on tasks");
		await agent.heartbeat([]);
		await eventually(async () => expect(await released()).toBeInstanceOf(Date));
	});
});
