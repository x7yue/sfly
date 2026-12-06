// 运行存下的节点输入总量：上限的边界、累计、失败时什么都不写、重放不重复计数、各写入处。
// HTTP API + 讲真实 gRPC 的假 Agent + 真实 PostgreSQL。
import { jsonBytes } from "@sfly/schema";
import { afterEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { queryRows, taskRows } from "./support/assign-size-fixture.js";
import { echo, type Node, orchestration, param, spawn } from "./support/chains.js";
import { eventually } from "./support/eventually.js";
import { ErrorKind, FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const P = "x".repeat(100);
const REF = "${{ params.p }}";
/** 每个 echo 节点存下的输入 `{ v: P }` 的字节数。 */
const SIZE = jsonBytes({ v: P }, 1000).bytes;
const MIB = 1024 * 1024;

const entry = (): Node => ({ id: "entry", kind: "entry", params: [param("p")] });
const stop = (id: string, subflow: string): Node => ({ id, kind: "stop_subflow", subflow });
const subflowEntry = (id: string): Node => ({
	id,
	kind: "subflow_entry",
	name: id,
	params: [param("x")],
});

describe("运行的节点输入总量", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	let afterReserveCalls: string[];

	/** 起一套控制面，上限用测试注入口给。 */
	const start = async (limitBytes: number, extra: { afterReserve?: () => void } = {}) => {
		afterReserveCalls = [];
		cp = await startTestControlPlane({
			dispatchHooks: {
				limits: { runInputBytes: limitBytes },
				afterReserve: (runId) => {
					afterReserveCalls.push(runId);
					extra.afterReserve?.();
				},
			},
		});
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
	};

	afterEach(async () => {
		await agent?.disconnect();
		await cp?.close();
	});

	const used = async (runId: string): Promise<number | undefined> => {
		const rows = await queryRows<{ inputs_bytes: string }>(
			cp.database.url,
			"select inputs_bytes from run_quotas where run_id = $1",
			[runId],
		);
		return rows[0] === undefined ? undefined : Number(rows[0].inputs_bytes);
	};

	const chain = (ids: string[], extra: Record<string, unknown> = {}) =>
		orchestration([[entry(), ...ids.map((id) => ({ ...echo(id, { v: REF }), ...extra }))]], []);

	it("上限恰好等于输入大小的节点派发，少一个字节的以配置错误失败，错误写明节点和上限", async () => {
		await start(SIZE);
		const ok = await api.triggerOk(await api.orchestrationWith(chain(["a"])), { p: P });
		const assigned = await agent.nextAssign();
		expect(assigned.runId).toBe(ok);
		expect(await used(ok)).toBe(SIZE);
		await agent.disconnect();
		await cp.close();

		await start(SIZE - 1);
		const run = await api.triggerOk(await api.orchestrationWith(chain(["a"])), { p: P });
		await eventually(async () => expect((await api.node(run, "a")).status).toBe("failed"));
		await agent.expectNoAssign();
		const node = await api.node(run, "a");
		expect(node.error?.kind).toBe("config_error");
		expect(node.error?.message).toContain("节点 a");
		expect(node.error?.message).toContain(`${SIZE - 1} 字节`);
		const [row] = await taskRows(cp.database.url, run, "a");
		expect(row?.inputs).toBeNull();
		expect(await used(run)).toBeUndefined();
	});

	it("控制面选项给的上限生效，整数 MiB 的上限在错误里写 MiB", async () => {
		cp = await startTestControlPlane({ runInputLimitBytes: 8 * MIB });
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
		const big = "z".repeat(900_000);
		const ids = Array.from({ length: 10 }, (_, i) => `n${i}`);
		const run = await api.triggerOk(await api.orchestrationWith(chain(ids)), { p: big });
		for (let i = 0; i < 9; i++) await agent.succeed(await agent.nextAssign());
		await eventually(async () => expect((await api.node(run, "n9")).status).toBe("failed"));
		const message = (await api.node(run, "n9")).error?.message;
		expect(message).toContain("节点 n9");
		expect(message).toContain("上限 8 MiB");
		expect((await api.node(run, "n8")).status).toBe("success");
	});

	it("同一次运行里各节点的输入累计：放不进的节点失败，之前已经派发的不受影响，计数不变", async () => {
		await start(2 * SIZE);
		const ok = await api.triggerOk(await api.orchestrationWith(chain(["a", "b"])), { p: P });
		await agent.succeed(await agent.nextAssign());
		const second = await agent.nextAssign();
		expect(second.nodeId).toBe("b");
		expect(await used(ok)).toBe(2 * SIZE);
		await agent.disconnect();
		await cp.close();

		await start(2 * SIZE - 1);
		const run = await api.triggerOk(await api.orchestrationWith(chain(["a", "b"])), { p: P });
		await agent.succeed(await agent.nextAssign());
		await eventually(async () => expect((await api.node(run, "b")).status).toBe("failed"));
		expect((await api.node(run, "a")).status).toBe("success");
		expect((await api.node(run, "b")).error?.kind).toBe("config_error");
		expect(await used(run)).toBe(SIZE);
		await agent.expectNoAssign();
	});

	it("总量已用尽之后，后面要记输入的节点都以配置错误失败，已在跑的任务照常出结果，运行照常结束", async () => {
		await start(10 * SIZE);
		const doc = orchestration(
			[[entry(), echo("a", { v: REF }), { ...echo("z", { v: REF }), always: true }]],
			[],
		);
		const run = await api.triggerOk(await api.orchestrationWith(doc), { p: P });
		const first = await agent.nextAssign();
		expect(await used(run)).toBe(SIZE);
		await queryRows(cp.database.url, "update run_quotas set inputs_bytes = $2 where run_id = $1", [
			run,
			10 * SIZE,
		]);
		await agent.fail(first, "boom", ErrorKind.NODE_ERROR);
		await eventually(async () => expect((await api.run(run)).status).toBe("failed"));
		expect((await api.node(run, "a")).error?.message).toBe("boom");
		const z = await api.node(run, "z");
		expect(z.status).toBe("failed");
		expect(z.error?.kind).toBe("config_error");
		expect(z.error?.message).toContain("节点 z");
		const [row] = await taskRows(cp.database.url, run, "z");
		expect(row?.inputs).toBeNull();
		await agent.expectNoAssign();
	});

	it("各次运行各算各的", async () => {
		await start(SIZE);
		const id = await api.orchestrationWith(chain(["a"]));
		const first = await api.triggerOk(id, { p: P });
		const second = await api.triggerOk(id, { p: P });
		await agent.nextAssign();
		await agent.nextAssign();
		expect(await used(first)).toBe(SIZE);
		expect(await used(second)).toBe(SIZE);
	});

	it("重试的每次尝试都存一份输入，都计入；放不进的那次以配置错误失败，不再重试", async () => {
		await start(2 * SIZE);
		const ok = await api.triggerOk(await api.orchestrationWith(chain(["a"], { retries: 2 })), {
			p: P,
		});
		await agent.fail(await agent.nextAssign(), "boom", ErrorKind.NODE_ERROR);
		const retry = await agent.nextAssign();
		expect(retry.attempt).toBe(2);
		expect(await used(ok)).toBe(2 * SIZE);
		await agent.fail(retry, "boom", ErrorKind.NODE_ERROR);
		await eventually(async () => expect((await api.node(ok, "a")).status).toBe("failed"));
		const node = await api.node(ok, "a");
		expect(node.error?.kind).toBe("config_error");
		expect(node.attempts.map((a) => a.attempt)).toEqual([1, 2, 3]);
		expect(await used(ok)).toBe(2 * SIZE);
		const rows = await taskRows(cp.database.url, ok, "a");
		expect(rows.map((r) => r.inputs === null)).toEqual([false, false, true]);
		await agent.expectNoAssign();
	});

	it("预留之后写入之前出错，整个事务回滚，计数和任务输入都没有留下", async () => {
		await start(10 * SIZE, {
			afterReserve: () => {
				throw new Error("injected");
			},
		});
		const id = await api.orchestrationWith(chain(["a"]));
		const res = await api.trigger(id, { p: P });
		expect(res.status).toBe(500);
		expect(afterReserveCalls.length).toBeGreaterThan(0);
		expect(await queryRows(cp.database.url, "select 1 from run_quotas")).toHaveLength(0);
		expect(
			await queryRows(cp.database.url, "select 1 from tasks where inputs is not null"),
		).toHaveLength(0);
	});

	it("运行的子流程：参数存两份（子流程实例和异步任务节点），都计入", async () => {
		const doc = orchestration(
			[
				[entry(), spawn("go", { x: REF })],
				[subflowEntry("sub"), echo("s", { v: "${{ params.x }}" })],
			],
			[["go", "sub"]],
		);
		const params = jsonBytes({ x: P }, 1000).bytes;
		await start(10 * SIZE);
		const run = await api.triggerOk(await api.orchestrationWith(doc), { p: P });
		const assigned = await agent.nextAssign();
		expect(assigned.nodeId).toBe("s");
		expect(await used(run)).toBe(2 * params + SIZE);
	});

	it("子流程的参数放不进：参数映射的节点以配置错误失败，没有子流程实例，也没有留下任务，计数不变", async () => {
		const doc = orchestration(
			[
				[entry(), spawn("go", { x: REF })],
				[subflowEntry("sub"), echo("s", { v: "${{ params.x }}" })],
			],
			[["go", "sub"]],
		);
		const params = jsonBytes({ x: P }, 1000).bytes;
		await start(2 * params - 1);
		const run = await api.triggerOk(await api.orchestrationWith(doc), { p: P });
		await eventually(async () => expect((await api.node(run, "go")).status).toBe("failed"));
		const node = await api.node(run, "go");
		expect(node.error?.kind).toBe("config_error");
		expect(node.error?.message).toContain("节点 go（参数映射）");
		expect(node.error?.message).toContain(`${2 * params - 1} 字节`);
		const view = await api.run(run);
		expect(view.chains).toHaveLength(1);
		expect(await used(run)).toBeUndefined();
		const children = await queryRows(
			cp.database.url,
			"select 1 from chain_instances where run_id = $1 and depth > 0",
			[run],
		);
		expect(children).toHaveLength(0);
		await agent.expectNoAssign();
	});

	it("停止子流程节点的任务也存输入，计入；放不进时以配置错误失败", async () => {
		const doc = orchestration(
			[
				[entry(), spawn("go"), echo("load", { v: "l" }), stop("halt", "mon")],
				[subflowEntry("mon"), echo("watch", { v: "w" })],
			],
			[["go", "mon"]],
		);
		const stopped = jsonBytes({ subflow: "mon" }, 1000).bytes;
		const small = jsonBytes({ v: "l" }, 1000).bytes;
		const spawnParams = jsonBytes({ x: null }, 1000).bytes;
		const before = 2 * spawnParams + 2 * small;
		// 放得下子流程和两个包节点，放不下停止节点的输入。
		await start(before + stopped - 1);
		const run = await api.triggerOk(await api.orchestrationWith(doc));
		const first = [await agent.nextAssign(), await agent.nextAssign()];
		await agent.succeed(first.find((t) => t.nodeId === "load") as (typeof first)[number]);
		await eventually(async () => expect((await api.node(run, "halt")).status).toBe("failed"));
		const node = await api.node(run, "halt");
		expect(node.error?.kind).toBe("config_error");
		expect(node.error?.message).toContain("节点 halt");
		expect(await used(run)).toBe(before);
		const [row] = await taskRows(cp.database.url, run, "halt");
		expect(row?.inputs).toBeNull();
	});

	it("停止子流程节点的输入放得进时计入", async () => {
		const doc = orchestration(
			[
				[entry(), spawn("go"), echo("load", { v: "l" }), stop("halt", "mon")],
				[subflowEntry("mon"), echo("watch", { v: "w" })],
			],
			[["go", "mon"]],
		);
		const stopped = jsonBytes({ subflow: "mon" }, 1000).bytes;
		const small = jsonBytes({ v: "l" }, 1000).bytes;
		const spawnParams = jsonBytes({ x: null }, 1000).bytes;
		const before = 2 * spawnParams + 2 * small;
		await start(before + stopped);
		const run = await api.triggerOk(await api.orchestrationWith(doc));
		const first = [await agent.nextAssign(), await agent.nextAssign()];
		await agent.succeed(first.find((t) => t.nodeId === "load") as (typeof first)[number]);
		await eventually(async () => expect(await used(run)).toBe(before + stopped));
		expect((await api.node(run, "halt")).error).toBeNull();
	});

	describe("输入没通过节点类型的输入检查（节点失败，输入照样存下来）", () => {
		const SMALL = jsonBytes({ v: "x" }, 1000).bytes;
		const strict = () =>
			orchestration(
				[
					[
						entry(),
						echo("a", { v: "x" }),
						{
							id: "b",
							kind: "package",
							package: "stub",
							node: "strict",
							inputs: { v: "${{ nodes.a.outputs.v }}" },
						},
					],
				],
				[],
			);
		const startStrict = async (limitBytes: number) => {
			await start(limitBytes);
			await publishPackage(cp, "stub", "1.0.1", {
				echo: ["v"],
				strict: {
					outputs: [],
					inputs: { properties: { v: { type: "integer" } }, required: ["v"] },
				},
			});
			const doc = { ...strict(), packages: { stub: "1.0.1" } };
			const run = await api.triggerOk(await api.orchestrationWith(doc), { p: P });
			await agent.succeed(await agent.nextAssign(), { v: P });
			await eventually(async () => expect((await api.node(run, "b")).status).toBe("failed"));
			return run;
		};

		it("放得进：输入计入，节点按输入检查的说明失败", async () => {
			const run = await startStrict(SMALL + SIZE);
			const node = await api.node(run, "b");
			expect(node.error?.message).not.toContain("节点输入总量");
			expect(await used(run)).toBe(SMALL + SIZE);
			const [row] = await taskRows(cp.database.url, run, "b");
			expect(row?.inputs).toEqual({ v: P });
		});

		it("放不进：节点以输入总量的说明失败，输入没有存", async () => {
			const run = await startStrict(SMALL + SIZE - 1);
			const node = await api.node(run, "b");
			expect(node.error?.kind).toBe("config_error");
			expect(node.error?.message).toContain(`${SMALL + SIZE - 1} 字节`);
			expect(await used(run)).toBe(SMALL);
			const [row] = await taskRows(cp.database.url, run, "b");
			expect(row?.inputs).toBeNull();
		});
	});
});
