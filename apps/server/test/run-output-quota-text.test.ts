// 运行节点结果总量里的失败文字。
import { jsonBytes, SECRET_MASK } from "@sfly/schema";
import { afterEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { queryRows, taskRows } from "./support/assign-size-fixture.js";
import { echo, type Node, orchestration, param, spawn } from "./support/chains.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const EMPTY = jsonBytes({}, 1000).bytes;
/** 失败文字用的字符串。 */
const MESSAGE = "é".repeat(30);
const LOCATION = "src/node.py:12";
const TEXT = 60 + LOCATION.length;
const TOKEN = "fake-token-4c1e9a7b";
const fixed = (node: string, limit: number) =>
	`节点 ${node} 的结果放不进这次运行的结果总量（上限 ${limit} 字节）。`;
/** 失败文字的大小。 */
const fixedBytes = (node: string, limit: number) => Buffer.byteLength(fixed(node, limit));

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

	it("失败文字记账：边界", async () => {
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
		expect(await used(run)).toBe(EMPTY + fixedBytes("a", EMPTY + TEXT - 1));
		const [leak] = await queryRows<{ n: string }>(
			cp.database.url,
			"select count(*)::text as n from tasks where error_message like '%éé%' or error_location like '%node.py%'",
		);
		expect(leak?.n).toBe("0");
	});

	it("失败文字记账：重试", async () => {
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

	it("失败文字记账：累计", async () => {
		await start(EMPTY + TEXT + TEXT - 1);
		const run = await api.triggerOk(await api.orchestrationWith(withNode({ retries: 1 })), {
			p: "x",
		});
		await failWith(MESSAGE);
		await failWith(MESSAGE);
		await eventually(async () => expect((await api.node(run, "a")).status).toBe("failed"));
		const rows = await stored(run, "a");
		expect(rows.map((r) => r.error_kind)).toEqual(["node_error", "env_error"]);
		expect(await used(run)).toBe(EMPTY + TEXT + fixedBytes("a", EMPTY + TEXT + TEXT - 1));
	});

	it("失败文字记账：取消", async () => {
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

	it("失败文字记账：失败路径", async () => {
		await start(EMPTY);
		const run = await api.triggerOk(await api.orchestrationWith(withNode()), { p: "x" });
		await failWith("", "");
		await eventually(async () => expect((await api.node(run, "a")).status).toBe("failed"));
		expect((await stored(run, "a"))[0]?.error_kind).toBe("node_error");
		expect(await used(run)).toBe(EMPTY);
	});

	it("失败文字记账：场景 1", async () => {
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
		expect(await used(over)).toBe(EMPTY + fixedBytes("a", EMPTY + bytes - 1));
	});

	it("失败文字记账：场景 2", async () => {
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
		expect(await used(full)).toBe(EMPTY + fixedBytes("a", EMPTY));
	});

	describe("失败文字：节点显示名", () => {
		const FIXED_MAX = 512;
		const FIXED_RE = /^节点 .* 的结果放不进这次运行的结果总量（上限 \d+ 字节）。$/s;

		const failFull = async (doc: ReturnType<typeof orchestration>, node: string) => {
			await start(EMPTY);
			const run = await api.triggerOk(await api.orchestrationWith(doc), { p: "x" });
			await failWith("boom");
			await eventually(async () => expect((await api.node(run, node)).status).toBe("failed"));
			const [row] = await stored(run, node);
			return { run, row };
		};

		it.each([
			["场景 1", "n".repeat(5000)],
			["场景 2", "𠮷".repeat(3000)],
		])("%s", async (_name, id) => {
			const doc = orchestration([[entry(), echo(id, {})]], []);
			const { run, row } = await failFull(doc, id);
			expect(row?.error_kind).toBe("env_error");
			expect(row?.error_location).toBeNull();
			expect(row?.error_message).toMatch(FIXED_RE);
			expect(row?.error_message).toContain("…");
			const bytes = Buffer.byteLength(row?.error_message ?? "");
			expect(bytes).toBeLessThanOrEqual(FIXED_MAX);
			expect(await used(run)).toBe(EMPTY + bytes);
		});

		it("节点显示名：子流程入口", async () => {
			const long = "子".repeat(5000);
			const doc = orchestration(
				[
					[entry(), spawn("go")],
					[{ id: "sub", kind: "subflow_entry", name: long, params: [param("x")] }],
				],
				[["go", "sub"]],
			);
			const spawnOut = jsonBytes({ chain_instance_id: "0".repeat(36) }, 1000).bytes;
			await start(EMPTY + spawnOut);
			const run = await api.triggerOk(await api.orchestrationWith(doc), { p: "x" });
			await eventually(async () =>
				expect((await stored(run, "sub"))[0]?.error_kind).toBe("env_error"),
			);
			const [row] = await stored(run, "sub");
			expect(row?.error_kind).toBe("env_error");
			expect(row?.error_message).toMatch(FIXED_RE);
			const bytes = Buffer.byteLength(row?.error_message ?? "");
			expect(bytes).toBeLessThanOrEqual(FIXED_MAX);
			expect(await used(run)).toBe(EMPTY + spawnOut + bytes);
		});
	});

	describe("服务端生成的失败文字", () => {
		const LONG = "z".repeat(50_000);
		const OUT_A = jsonBytes({ v: LONG }, 1_000_000).bytes;
		const strictDoc = (secret: boolean) => ({
			...orchestration(
				[
					[
						entry(secret),
						echo("a", {}),
						{
							id: "b",
							kind: "package",
							package: "stub",
							node: "strict",
							inputs: { v: "${{ params.p }}-${{ nodes.a.outputs.v }}" },
						} as Node,
					],
				],
				[],
			),
			packages: { stub: "1.0.1" },
		});
		const startStrict = async (outputBytes: number) => {
			await start(outputBytes);
			await publishPackage(cp, "stub", "1.0.1", {
				echo: ["v"],
				strict: {
					outputs: [],
					inputs: { properties: { v: { type: "integer" } }, required: ["v"] },
				},
			});
		};
		const trigger = async (secret: boolean, value: string) => {
			const run = await api.triggerOk(await api.orchestrationWith(strictDoc(secret)), { p: value });
			await agent.succeed(await agent.nextAssign(), { v: LONG });
			await eventually(async () => expect((await api.node(run, "b")).status).toBe("failed"));
			return run;
		};

		it("服务端生成的失败文字：场景 1", async () => {
			await startStrict(10 * 1024 * 1024);
			const run = await trigger(false, "x");
			const [row] = await stored(run, "b");
			expect(row?.error_kind).toBe("config_error");
			const bytes = Buffer.byteLength(row?.error_message ?? "");
			expect(bytes).toBeGreaterThan(LONG.length);
			expect(await used(run)).toBe(EMPTY + OUT_A + bytes);
		});

		it("服务端生成的失败文字：场景 2", async () => {
			await startStrict(10 * 1024 * 1024);
			const run = await trigger(true, TOKEN);
			const [row] = await stored(run, "b");
			expect(row?.error_message).toContain(SECRET_MASK);
			expect(row?.error_message).not.toContain(TOKEN);
			expect(await used(run)).toBe(EMPTY + OUT_A + Buffer.byteLength(row?.error_message ?? ""));
		});

		it("服务端生成的失败文字：场景 3", async () => {
			const limit = EMPTY + OUT_A + 1000;
			await startStrict(limit);
			const run = await trigger(false, "x");
			const [row] = await stored(run, "b");
			expect(row).toEqual({
				error_kind: "env_error",
				error_message: fixed("b", limit),
				error_location: null,
			});
			const [leak] = await queryRows<{ n: string }>(
				cp.database.url,
				"select count(*)::text as n from tasks where error_message like '%zzzzzzzz%'",
			);
			expect(leak?.n).toBe("0");
			expect(await used(run)).toBe(EMPTY + OUT_A + fixedBytes("b", limit));
		});
	});
});
