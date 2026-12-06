// 运行存下的节点结果总量：上限的边界、放不进时节点以环境错误失败（不重试）、各写入处、打码时原样副本一起计。
// HTTP API + 讲真实 gRPC 的假 Agent + 真实 PostgreSQL。
import { jsonBytes, SECRET_MASK } from "@sfly/schema";
import { afterEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { queryRows, taskRows } from "./support/assign-size-fixture.js";
import { echo, type Node, orchestration, param, spawn } from "./support/chains.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const P = "x".repeat(100);
/** 每个 echo 节点交出的结果 `{ v: P }` 的字节数。 */
const OUT = { v: P };
const SIZE = jsonBytes(OUT, 1000).bytes;
/** 入口节点的结果 `{}`。 */
const EMPTY = jsonBytes({}, 1000).bytes;
const TOKEN = "fake-token-4c1e9a7b";

const entry = (): Node => ({ id: "entry", kind: "entry", params: [param("p")] });
const stop = (id: string, subflow: string): Node => ({ id, kind: "stop_subflow", subflow });
const message = (node: string, limit: number) =>
	`节点 ${node} 的结果放不进这次运行的结果总量（上限 ${limit} 字节）。`;
/** 固定的一句存下来的长度（它也计进总量）。 */
const messageBytes = (node: string, limit: number) => Buffer.byteLength(message(node, limit));

describe("运行的节点结果总量", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;

	const start = async (outputBytes: number) => {
		cp = await startTestControlPlane({
			dispatchHooks: { limits: { runOutputBytes: outputBytes } },
		});
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
	};
	afterEach(async () => {
		await agent?.disconnect();
		await cp?.close();
	});

	const used = async (runId: string) =>
		Number(
			(
				await queryRows<{ n: string }>(
					cp.database.url,
					"select outputs_bytes::text as n from run_quotas where run_id = $1",
					[runId],
				)
			)[0]?.n,
		);
	const outputsOf = async (runId: string, node: string) =>
		(
			await queryRows<{ outputs: unknown }>(
				cp.database.url,
				"select outputs from tasks where run_id = $1 and node_id = $2",
				[runId, node],
			)
		).map((r) => r.outputs);
	const chain = (extra: Record<string, unknown> = {}) =>
		orchestration([[entry(), { ...echo("a", {}), ...extra }, echo("b", {})]], []);

	it("上限恰好等于入口结果加节点结果：记下并计入；少一个字节：节点以环境错误失败，结果没有存", async () => {
		await start(EMPTY + SIZE);
		const ok = await api.triggerOk(await api.orchestrationWith(chain()), { p: "x" });
		await agent.succeed(await agent.nextAssign(), OUT);
		await eventually(async () => expect(await used(ok)).toBe(EMPTY + SIZE));
		expect(await outputsOf(ok, "a")).toEqual([OUT]);
		expect((await api.node(ok, "a")).error).toBeNull();
		await agent.disconnect();
		await cp.close();

		await start(EMPTY + SIZE - 1);
		const run = await api.triggerOk(await api.orchestrationWith(chain()), { p: "x" });
		await agent.succeed(await agent.nextAssign(), OUT);
		await eventually(async () => expect((await api.node(run, "a")).status).toBe("failed"));
		const node = await api.node(run, "a");
		expect(node.error?.kind).toBe("env_error");
		expect(node.error?.message).toBe(message("a", EMPTY + SIZE - 1));
		// 失败文字（固定的一句）放得进，计进总量。
		expect(await used(run)).toBe(EMPTY + Buffer.byteLength(message("a", EMPTY + SIZE - 1)));
		expect(await outputsOf(run, "a")).toEqual([null]);
		// 失败之后的普通节点跳过，运行以失败结束。
		await eventually(async () => expect((await api.run(run)).status).toBe("failed"));
		expect((await api.node(run, "b")).status).toBe("skipped");
	});

	it("环境错误不重试：有重试次数的节点只有一次尝试", async () => {
		await start(EMPTY + SIZE - 1);
		const run = await api.triggerOk(await api.orchestrationWith(chain({ retries: 2 })), {
			p: "x",
		});
		await agent.succeed(await agent.nextAssign(), OUT);
		await eventually(async () => expect((await api.node(run, "a")).status).toBe("failed"));
		await agent.expectNoAssign();
		expect(await taskRows(cp.database.url, run, "a")).toHaveLength(1);
	});

	it("结果放得进时有重试次数的节点照常重试：失败的尝试不占结果总量", async () => {
		await start(EMPTY + SIZE);
		const run = await api.triggerOk(await api.orchestrationWith(chain({ retries: 1 })), {
			p: "x",
		});
		await agent.fail(await agent.nextAssign(), "");
		await agent.succeed(await agent.nextAssign(), OUT);
		await eventually(async () => expect(await used(run)).toBe(EMPTY + SIZE));
		expect(await taskRows(cp.database.url, run, "a")).toHaveLength(2);
	});

	it("入口节点的空结果也计入，放不进时入口节点以环境错误失败", async () => {
		await start(EMPTY - 1);
		const run = await api.triggerOk(await api.orchestrationWith(chain()), { p: "x" });
		await eventually(async () => expect((await api.run(run)).status).toBe("failed"));
		const node = await api.node(run, "entry");
		expect(node.error?.kind).toBe("env_error");
		expect(node.error?.message).toBe(message("entry", EMPTY - 1));
		await agent.expectNoAssign();
		expect(await outputsOf(run, "entry")).toEqual([null]);
	});

	describe("子流程", () => {
		const subflowEntry = (id: string): Node => ({
			id,
			kind: "subflow_entry",
			name: id,
			params: [param("x")],
		});
		const withStop = () =>
			orchestration(
				[[entry(), spawn("go"), stop("halt", "mon")], [subflowEntry("mon")]],
				[["go", "mon"]],
			);
		const spawnOut = jsonBytes({ chain_instance_id: "0".repeat(36) }, 1000).bytes;

		it("启动子流程的任务结果 {chain_instance_id} 计入：放不进时节点以环境错误失败，没有子流程实例", async () => {
			await start(EMPTY + spawnOut - 1);
			const run = await api.triggerOk(await api.orchestrationWith(withStop()), { p: "x" });
			await eventually(async () => expect((await api.node(run, "go")).status).toBe("failed"));
			const node = await api.node(run, "go");
			expect(node.error?.kind).toBe("env_error");
			expect(node.error?.message).toBe(message("go", EMPTY + spawnOut - 1));
			expect((await api.run(run)).chains).toHaveLength(1);
			expect(await used(run)).toBe(EMPTY + messageBytes("go", EMPTY + spawnOut - 1));
		});

		it("子流程入口的空结果和停止子流程节点的结果计入：恰好放得进时成功，少一个字节时停止节点以环境错误失败", async () => {
			const status = jsonBytes({ status: "success" }, 1000).bytes;
			const before = EMPTY + spawnOut + EMPTY;
			await start(before + status);
			const ok = await api.triggerOk(await api.orchestrationWith(withStop()), { p: "x" });
			await eventually(async () => expect((await api.run(ok)).status).toBe("success"));
			expect(await used(ok)).toBe(before + status);
			expect(await outputsOf(ok, "halt")).toEqual([{ status: "success" }]);
			await agent.disconnect();
			await cp.close();

			await start(before + status - 1);
			const run = await api.triggerOk(await api.orchestrationWith(withStop()), { p: "x" });
			await eventually(async () => expect((await api.node(run, "halt")).status).toBe("failed"));
			const node = await api.node(run, "halt");
			expect(node.error?.kind).toBe("env_error");
			expect(node.error?.message).toBe(message("halt", before + status - 1));
			expect(await used(run)).toBe(before + messageBytes("halt", before + status - 1));
			expect(await outputsOf(run, "halt")).toEqual([null]);
			await eventually(async () => expect((await api.run(run)).status).toBe("failed"));
		});
	});

	it("写入时打码：打码后存的一份和副本里原样的一份都计入，放不进时副本也不写", async () => {
		const raw = { v: `https://x.test/?t=${TOKEN}` };
		const masked = { v: `https://x.test/?t=${SECRET_MASK}` };
		const both = jsonBytes(raw, 1000).bytes + jsonBytes(masked, 1000).bytes;
		const doc = orchestration(
			[[{ id: "entry", kind: "entry", params: [param("p", { secret: true })] }, echo("a", {})]],
			[],
		);
		await start(EMPTY + both);
		const run = await api.triggerOk(await api.orchestrationWith(doc), { p: TOKEN });
		await agent.succeed(await agent.nextAssign(), raw);
		await eventually(async () => expect(await used(run)).toBe(EMPTY + both));
		expect(await outputsOf(run, "a")).toEqual([masked]);
		await agent.disconnect();
		await cp.close();

		await start(EMPTY + both - 1);
		const over = await api.triggerOk(await api.orchestrationWith(doc), { p: TOKEN });
		await agent.succeed(await agent.nextAssign(), raw);
		await eventually(async () => expect((await api.node(over, "a")).status).toBe("failed"));
		expect((await api.node(over, "a")).error?.kind).toBe("env_error");
		expect(await used(over)).toBe(EMPTY + messageBytes("a", EMPTY + both - 1));
		expect(await outputsOf(over, "a")).toEqual([null]);
	});
});
