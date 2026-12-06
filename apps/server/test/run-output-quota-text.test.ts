// 运行存下的节点结果总量：节点失败、取消带的文字（和位置）也计入；放得进照常存，放不进时按固定的一句、环境错误存（失败）
// 或不存文字（取消），原文不落库。HTTP API + 讲真实 gRPC 的假 Agent + 真实 PostgreSQL。
import { jsonBytes, SECRET_MASK } from "@sfly/schema";
import { afterEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { queryRows, taskRows } from "./support/assign-size-fixture.js";
import { echo, type Node, orchestration, param } from "./support/chains.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const EMPTY = jsonBytes({}, 1000).bytes;
/** 二字节的字符 30 个：60 字节；字符数是 30。 */
const MESSAGE = "é".repeat(30);
const LOCATION = "src/node.py:12";
const TEXT = 60 + LOCATION.length;
const TOKEN = "fake-token-4c1e9a7b";
const fixed = (node: string, limit: number) =>
	`节点 ${node} 的结果放不进这次运行的结果总量（上限 ${limit} 字节）。`;

const entry = (secret = false): Node => ({
	id: "entry",
	kind: "entry",
	params: [param("p", secret ? { secret: true } : {})],
});

describe("运行的节点结果总量里的失败文字", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;

	const start = async (outputBytes: number, inputBytes?: number) => {
		cp = await startTestControlPlane({
			dispatchHooks: {
				limits: {
					runOutputBytes: outputBytes,
					...(inputBytes === undefined ? {} : { runInputBytes: inputBytes }),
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
	const stored = (runId: string, node: string) =>
		queryRows<{
			error_kind: string | null;
			error_message: string | null;
			error_location: string | null;
		}>(
			cp.database.url,
			"select error_kind, error_message, error_location from tasks where run_id = $1 and node_id = $2 order by attempt",
			[runId, node],
		);
	const withNode = (extra: Record<string, unknown> = {}, secret = false) =>
		orchestration([[entry(secret), { ...echo("a", {}), ...extra }, echo("b", {})]], []);
	const failWith = async (message: string, location = LOCATION) =>
		agent.fail(await agent.nextAssign(), message, undefined, undefined, location);

	it("上限恰好等于文字的字节数：原样存并计入（按字节，不是字符数）；少一个字节：固定的一句、环境错误、位置置空，原文不落库", async () => {
		await start(EMPTY + TEXT);
		const ok = await api.triggerOk(await api.orchestrationWith(withNode()), { p: "x" });
		await failWith(MESSAGE);
		await eventually(async () => expect((await api.node(ok, "a")).status).toBe("failed"));
		expect(await stored(ok, "a")).toEqual([
			{ error_kind: "node_error", error_message: MESSAGE, error_location: LOCATION },
		]);
		expect(await used(ok)).toBe(EMPTY + TEXT);
		await agent.disconnect();
		await cp.close();

		await start(EMPTY + TEXT - 1);
		const run = await api.triggerOk(await api.orchestrationWith(withNode()), { p: "x" });
		await failWith(MESSAGE);
		await eventually(async () => expect((await api.node(run, "a")).status).toBe("failed"));
		expect(await stored(run, "a")).toEqual([
			{
				error_kind: "env_error",
				error_message: fixed("a", EMPTY + TEXT - 1),
				error_location: null,
			},
		]);
		expect(await used(run)).toBe(EMPTY);
		const [leak] = await queryRows<{ n: string }>(
			cp.database.url,
			"select count(*)::text as n from tasks where error_message like '%éé%' or error_location like '%node.py%'",
		);
		expect(leak?.n).toBe("0");
	});

	it("环境错误不重试：有重试次数的节点放不进时只有一次尝试；放得进的失败照常重试", async () => {
		await start(EMPTY + TEXT - 1);
		const run = await api.triggerOk(await api.orchestrationWith(withNode({ retries: 2 })), {
			p: "x",
		});
		await failWith(MESSAGE);
		await eventually(async () => expect((await api.node(run, "a")).status).toBe("failed"));
		await agent.expectNoAssign();
		expect(await taskRows(cp.database.url, run, "a")).toHaveLength(1);
		await agent.disconnect();
		await cp.close();

		await start(EMPTY + TEXT);
		await api.triggerOk(await api.orchestrationWith(withNode({ retries: 2 })), {
			p: "x",
		});
		await failWith(MESSAGE);
		const second = await agent.nextAssign();
		expect(second.attempt).toBe(2);
	});

	it("同一个运行里几次失败的文字累计：放不进的那次不增加计数", async () => {
		await start(EMPTY + TEXT + TEXT - 1);
		const run = await api.triggerOk(await api.orchestrationWith(withNode({ retries: 1 })), {
			p: "x",
		});
		await failWith(MESSAGE);
		await failWith(MESSAGE);
		await eventually(async () => expect((await api.node(run, "a")).status).toBe("failed"));
		const rows = await stored(run, "a");
		expect(rows.map((r) => r.error_kind)).toEqual(["node_error", "env_error"]);
		expect(await used(run)).toBe(EMPTY + TEXT);
	});

	it("取消带的文字放不进：状态仍是已取消，文字不存；放得进时照存", async () => {
		await start(EMPTY + 59);
		const run = await api.triggerOk(await api.orchestrationWith(withNode()), { p: "x" });
		const task = await agent.nextAssign();
		await api.cancel(run);
		await agent.nextCancel();
		await agent.cancelled(task, MESSAGE);
		await eventually(async () => expect((await api.run(run)).status).toBe("cancelled"));
		expect(await stored(run, "a")).toEqual([
			{ error_kind: null, error_message: null, error_location: null },
		]);
		expect((await api.node(run, "a")).status).toBe("cancelled");
		expect(await used(run)).toBe(EMPTY);
		await agent.disconnect();
		await cp.close();

		await start(EMPTY + 60);
		const ok = await api.triggerOk(await api.orchestrationWith(withNode()), { p: "x" });
		const first = await agent.nextAssign();
		await api.cancel(ok);
		await agent.nextCancel();
		await agent.cancelled(first, MESSAGE);
		await eventually(async () => expect((await api.run(ok)).status).toBe("cancelled"));
		expect((await stored(ok, "a"))[0]?.error_message).toBe(MESSAGE);
		expect(await used(ok)).toBe(EMPTY + 60);
	});

	it("没有文字的失败不预留：总量已满时错误类型也不变", async () => {
		await start(EMPTY);
		const run = await api.triggerOk(await api.orchestrationWith(withNode()), { p: "x" });
		await failWith("", "");
		await eventually(async () => expect((await api.node(run, "a")).status).toBe("failed"));
		expect((await stored(run, "a"))[0]?.error_kind).toBe("node_error");
		expect(await used(run)).toBe(EMPTY);
	});

	it("计的是打码之后存的那份：恰好等于打码后的字节数时放得进，少一个字节放不进", async () => {
		const raw = `t=${TOKEN} ${MESSAGE}`;
		const masked = `t=${SECRET_MASK} ${MESSAGE}`;
		const bytes = Buffer.byteLength(masked) + LOCATION.length;
		expect(Buffer.byteLength(raw)).toBeGreaterThan(Buffer.byteLength(masked));
		await start(EMPTY + bytes);
		const ok = await api.triggerOk(await api.orchestrationWith(withNode({}, true)), {
			p: TOKEN,
		});
		await failWith(raw);
		await eventually(async () => expect((await api.node(ok, "a")).status).toBe("failed"));
		expect((await stored(ok, "a"))[0]?.error_message).toBe(masked);
		expect(await used(ok)).toBe(EMPTY + bytes);
		await agent.disconnect();
		await cp.close();

		await start(EMPTY + bytes - 1);
		const over = await api.triggerOk(await api.orchestrationWith(withNode({}, true)), {
			p: TOKEN,
		});
		await failWith(raw);
		await eventually(async () => expect((await api.node(over, "a")).status).toBe("failed"));
		expect((await stored(over, "a"))[0]?.error_kind).toBe("env_error");
		expect(await used(over)).toBe(EMPTY);
	});

	it("服务端自己生成的短原因也一样：总量占满时配置错误换成固定的一句、环境错误", async () => {
		const big = orchestration([[entry(), echo("a", { v: "${{ params.p }}" })]], []);
		await start(EMPTY + 100_000, 10);
		const open = await api.triggerOk(await api.orchestrationWith(big), { p: "x".repeat(50) });
		await eventually(async () => expect((await api.node(open, "a")).status).toBe("failed"));
		expect((await api.node(open, "a")).error?.kind).toBe("config_error");
		await agent.disconnect();
		await cp.close();

		await start(EMPTY, 10);
		const full = await api.triggerOk(await api.orchestrationWith(big), { p: "x".repeat(50) });
		await eventually(async () => expect((await api.node(full, "a")).status).toBe("failed"));
		const node = await api.node(full, "a");
		expect(node.error?.kind).toBe("env_error");
		expect(node.error?.message).toBe(fixed("a", EMPTY));
		expect(await used(full)).toBe(EMPTY);
	});
});
