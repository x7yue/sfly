// 历史运行的后台迁移（#503）的测试共用：一个子流程才带来 secret 参数的场景、跑完一个 #505 之前样子的运行、把库和日志文件读成文字。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import type { ApiClient } from "./api-client.js";
import { eventually } from "./eventually.js";
import { type AssignedTask, ErrorKind, type FakeAgent } from "./fake-agent.js";
import { publishBench } from "./focus-items.js";
import { publishPackage } from "./package-archive.js";
import type { TestControlPlane } from "./test-control-plane.js";

/** 后来才成为 secret 的值：入口参数 user 不是 secret，经参数映射传给子流程 subB 的 secret 参数 k 之后才是。 */
export const LATE = "fake-late-secret-8e41";
export const T0 = Date.UTC(2026, 0, 1);

/** sa 在子流程 subA 里（节点包 meter，报带标签 user 的指标 conn）；b 结束之后 x2 才创建 subB，它的 secret 参数 k 取 user 的值。 */
export const HISTORY_DOC = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [{ name: "user", type: "string" }] },
		{ id: "x1", kind: "async", params: {} },
		{ id: "subA", kind: "subflow_entry", name: "A", params: [] },
		{ id: "sa", kind: "package", package: "meter", node: "load" },
		{ id: "b", kind: "package", package: "bench", node: "probe" },
		{ id: "x2", kind: "async", params: { k: "${{ params.user }}" } },
		{
			id: "subB",
			kind: "subflow_entry",
			name: "B",
			params: [{ name: "k", type: "string", secret: true }],
		},
	],
	edges: [
		{ from: "entry", to: "x1", kind: "chain" },
		{ from: "x1", to: "b", kind: "chain" },
		{ from: "b", to: "x2", kind: "chain" },
		{ from: "x1", to: "subA", kind: "dispatch" },
		{ from: "subA", to: "sa", kind: "chain" },
		{ from: "x2", to: "subB", kind: "dispatch" },
	],
	packages: { bench: "1.0.0", meter: "1.0.0" },
};

/** 场景要的节点包：bench（关注项测试的那个）和 meter（指标 conn 带标签 user，pair 带标签 host、user）。 */
export async function publishHistoryPackages(cp: TestControlPlane): Promise<void> {
	await publishBench(cp);
	await publishPackage(cp, "meter", "1.0.0", {
		load: {
			outputs: [],
			metrics: [
				{ name: "conn", unit: "", kind: "gauge", labels: ["user"] },
				{ name: "pair", unit: "", kind: "gauge", labels: ["host", "user"] },
			],
		},
	});
}

/** 一个指标点：conn，标签 user 是 `user`。 */
export const connPoint = (user: string, second: number, value: number) => ({
	name: "conn",
	labels: { user },
	timeUnixS: BigInt(Math.floor(T0 / 1000) + second),
	value,
	min: value,
	max: value,
});

/** 一个指标点：pair，标签 host 和 user。 */
export const pairPoint = (host: string, user: string, value: number) => ({
	...connPoint(user, 1, value),
	name: "pair",
	labels: { host, user },
});

type Point = ReturnType<typeof connPoint>;

/**
 * 跑完一个之前的运行（`api` 是 `LegacyRunsApi`）：sa 在 subB 创建之前写日志、报进度、动作和指标（含 `value`，那时还不是 secret 值，
 * 写进去是原文；指标里另有一个打码之后会和它重名的序列，`extraPoints` 再加几个点），b 成功之后 subB 创建，sa 以含 `value` 的错误失败。
 */
export async function finishedHistoryRun(
	api: ApiClient,
	agent: FakeAgent,
	value = LATE,
	extraPoints: (value: string) => Point[] = () => [],
): Promise<{ runId: string; sa: AssignedTask }> {
	const id = await api.orchestrationWith(HISTORY_DOC);
	const runId = await api.triggerOk(id, { user: value });
	const first = await agent.nextAssign();
	const second = await agent.nextAssign();
	const [sa, b] = first.nodeId === "sa" ? [first, second] : [second, first];
	agent.logs(sa, [
		[1, `user ${value} logged in`],
		[2, `retry x${value}y`],
	]);
	agent.progress(sa, 1, 2, `step for ${value}`);
	agent.actions(sa, [
		agent.actionStart(1, `call ${value}`, T0 + 1_000, { fields: { who: value } }),
		agent.actionEnd(1, "failed", T0 + 2_000, { reason: `no ${value}` }),
	]);
	agent.metrics(sa, [
		connPoint(`x-${value}`, 1, 1),
		connPoint("x-******", 1, 2),
		...extraPoints(value),
	]);
	await eventually(async () => {
		const page = await api.getJson<{ lines: unknown[] }>(`/tasks/${sa.taskId}/logs`);
		expect(page.lines).toHaveLength(2);
		const details = await api.getJson<{ actions: unknown[] }>(`/tasks/${sa.taskId}/actions`);
		expect(details.actions).toHaveLength(1);
	});
	await agent.succeed(b);
	await eventually(async () =>
		expect((await api.run(runId)).chains.map((c) => c.chain_id)).toContain("subB"),
	);
	await agent.fail(sa, `failed for ${value}`, ErrorKind.NODE_ERROR, undefined, `at ${value}`);
	await eventually(async () => expect((await api.run(runId)).ended_at).not.toBeNull());
	return { runId, sa };
}

/** 库里所有表（含指标的分区）的文字，加上数据目录里所有日志文件（含 `.orig`）。 */
export async function storedText(
	cp: TestControlPlane,
	query: <T>(text: string) => Promise<T[]>,
): Promise<string> {
	const parts: string[] = [];
	for (const { name } of await query<{ name: string }>(
		"select tablename as name from pg_tables where schemaname = 'public'",
	)) {
		parts.push(
			...(await query<{ row: string }>(`select t::text as row from "${name}" t`)).map((r) => r.row),
		);
	}
	const logs = join(cp.dataDir, "logs");
	for (const run of await readdir(logs).catch(() => [])) {
		for (const file of await readdir(join(logs, run))) {
			parts.push(await readFile(join(logs, run, file), "utf8"));
		}
	}
	return parts.join("\n");
}
