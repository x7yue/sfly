// 节点输入引用前面节点的输出。
import {
	InputsTooLargeError,
	InvalidReferenceError,
	ResolveBudget,
	resolveInputs,
} from "@sfly/orchestration";
import { MAX_SERVER_MESSAGE_BYTES, SECRET_MASK } from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { databaseOn, openDatabase } from "../src/db/database.js";
import { CheckedPool } from "../src/db/transaction-context.js";
import {
	type EarlierScope,
	loadEarlierOutputs,
	resolveInputsIn,
} from "../src/engine/earlier-outputs.js";
import { ApiClient } from "./support/api-client.js";
import { queryRows } from "./support/assign-size-fixture.js";
import { echo, orchestration, param, spawn } from "./support/chains.js";
import { modelEarlierOutputs } from "./support/earlier-outputs-model.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** echo 节点声明的输出键。 */
const OUTPUTS = ["v", "w", "missing"];

interface ScopeCase {
	earlierOutputs: Map<string, Record<string, unknown>>;
	taskIds: Map<string, string>;
	always: boolean;
	over?: EarlierScope["over"];
}

/** 入口节点 + 若干 stub/echo 包节点串成的单链。 */
function chain(
	nodes: Array<Record<string, unknown>>,
	entryParams: Array<Record<string, unknown>> = [],
): Record<string, unknown> {
	const all: Array<Record<string, unknown>> = [
		{ id: "entry", kind: "entry", params: entryParams },
		...nodes.map((n) => ({ kind: "package", package: "stub", node: "echo", ...n })),
	];
	return {
		default_agent: "agent-a",
		nodes: all,
		edges: all.slice(1).map((n, i) => ({ from: all[i]?.id, to: n.id, kind: "chain" })),
		packages: { stub: "1.0.0" },
	};
}

const NODES = ["a", "b", "c", "d", "e", "f"];
/** 成功的节点和它们的输出：b 失败，d 被跳过（c、e、f 是 always 节点）。 */
const SUCCEEDED: Record<string, Record<string, unknown>> = {
	a: { v: 1, w: "A" },
	c: { v: null, w: "C" },
	e: {},
	f: { v: "F" },
};

function largestFitting(inputs: Record<string, unknown>): number {
	const fits = (length: number): boolean => {
		const earlierOutputs = new Map([["a", { v: "x".repeat(length) }]]);
		try {
			resolveInputs(
				inputs,
				{ params: {}, earlierOutputs, missingAsNull: false },
				new ResolveBudget(MAX_SERVER_MESSAGE_BYTES),
			);
			return true;
		} catch (error) {
			if (error instanceof InputsTooLargeError) return false;
			throw error;
		}
	};
	let low = 0;
	let high = MAX_SERVER_MESSAGE_BYTES;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (fits(mid)) low = mid;
		else high = mid - 1;
	}
	return low;
}

function manyRefs(times: number): Record<string, unknown> {
	return Object.fromEntries(
		Array.from({ length: times }, (_, i) => [`n${i}`, "${{ nodes.a.outputs.v }}"]),
	);
}

interface Sample {
	uses: Array<[string, string]>;
	inputs: Record<string, unknown>;
}

function samples(): Sample[] {
	const ref = (node: string, key: string) => `\${{ nodes.${node}.outputs.${key} }}`;
	const names = [...NODES, "ghost"];
	const result: Sample[] = [
		{ uses: [], inputs: { x: 1 } },
		{ uses: [], inputs: { "${{ nodes.a.outputs.v }}": "x" } },
	];
	const all: Record<string, unknown> = {};
	const allUses: Array<[string, string]> = [];
	for (const node of names) {
		for (const key of ["v", "w", "missing"]) {
			result.push({ uses: [[node, key]], inputs: { x: ref(node, key) } });
			result.push({ uses: [[node, key]], inputs: { x: `p ${ref(node, key)} q` } });
			result.push({ uses: [[node, key]], inputs: { x: [{ y: ref(node, key) }] } });
			all[`${node}_${key}`] = ref(node, key);
			allUses.push([node, key]);
		}
	}
	result.push({ uses: allUses, inputs: all });
	result.push({
		uses: [
			["a", "v"],
			["c", "w"],
		],
		inputs: { x: ref("a", "v"), y: [ref("c", "w")] },
	});
	result.push({
		uses: [
			["b", "v"],
			["d", "w"],
		],
		inputs: { x: `p ${ref("b", "v")}`, y: { z: ref("d", "w") } },
	});
	result.push({
		uses: [
			["a", "v"],
			["a", "v"],
			["a", "w"],
		],
		inputs: { x: ref("a", "v"), y: `${ref("a", "v")}${ref("a", "w")}` },
	});
	return result;
}

describe("前面节点的输出", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: OUTPUTS });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
	});
	afterEach(async () => {
		await agent.disconnect();
		await cp.close();
	});

	/** 依次完成前面的节点（按给定的输出），返回下一个派发的任务。 */
	const finish = async (outputs: Array<Record<string, unknown>>) => {
		for (const out of outputs) await agent.succeed(await agent.nextAssign(), out);
		return agent.nextAssign();
	};

	it("解析结果与预期一致", async () => {
		const id = await api.orchestrationWith(
			chain([
				{ id: "a" },
				{ id: "b" },
				{ id: "c" },
				{
					id: "sink",
					inputs: {
						whole: "${{ nodes.a.outputs.v }}",
						text: "x ${{ nodes.c.outputs.w }} y ${{ nodes.a.outputs.w }}",
						list: ["${{ nodes.c.outputs.v }}", { k: "${{ nodes.a.outputs.w }}" }],
					},
				},
			]),
		);
		await api.triggerOk(id);
		const sink = await finish([{ v: 1, w: "A" }, { v: 2 }, { v: 3, w: "C" }]);
		expect(sink).toMatchObject({ nodeId: "sink" });
		expect(sink.inputs).toEqual({ whole: 1, text: "x C y A", list: [3, { k: "A" }] });
	});

	it("引用到的节点都能取到", async () => {
		const id = await api.orchestrationWith(
			chain([
				{ id: "a" },
				{ id: "b" },
				{ id: "c", inputs: { x: "${{ nodes.a.outputs.v }}" } },
				{ id: "d", inputs: { x: "${{ nodes.b.outputs.v }}", y: "${{ nodes.c.outputs.v }}" } },
			]),
		);
		await api.triggerOk(id);
		await agent.succeed(await agent.nextAssign(), { v: "A" });
		await agent.succeed(await agent.nextAssign(), { v: "B" });
		const c = await agent.nextAssign();
		expect(c.inputs).toEqual({ x: "A" });
		await agent.succeed(c, { v: "C" });
		const d = await agent.nextAssign();
		expect(d.inputs).toEqual({ x: "B", y: "C" });
	});

	it("缺失的值和 null 分得清", async () => {
		const id = await api.orchestrationWith(
			chain([
				{ id: "a" },
				{ id: "b", inputs: { n: "${{ nodes.a.outputs.v }}" } },
				{ id: "c", inputs: { n: "${{ nodes.a.outputs.missing }}" } },
			]),
		);
		const runId = await api.triggerOk(id);
		const b = await finish([{ v: null }]);
		expect(b.inputs).toEqual({ n: null });
		await agent.succeed(b, {});
		await eventually(async () => expect((await api.node(runId, "c")).status).toBe("failed"));
		const c = await api.node(runId, "c");
		expect(c.error?.kind).toBe("config_error");
		expect(c.error?.message).toContain("output 'missing' of nodes.a is missing");
		await agent.expectNoAssign();
	});

	it("没有输出的节点按空处理", async () => {
		const normal = await api.orchestrationWith(
			chain([{ id: "a" }, { id: "b", inputs: { n: "${{ nodes.a.outputs.v }}" } }]),
			"normal",
		);
		const runId = await api.triggerOk(normal);
		await agent.succeed(await agent.nextAssign(), {});
		await eventually(async () => expect((await api.node(runId, "b")).status).toBe("failed"));
		const failed = await api.node(runId, "b");
		expect(failed.error?.message).toContain("output 'v' of nodes.a is missing");

		const always = await api.orchestrationWith(
			chain([{ id: "a" }, { id: "b", always: true, inputs: { n: "${{ nodes.a.outputs.v }}" } }]),
			"always",
		);
		await api.triggerOk(always);
		const b = await finish([{}]);
		expect(b).toMatchObject({ nodeId: "b" });
		expect(b.inputs).toEqual({ n: null });
	});

	it("引用缺失的值时这一步以配置错误失败", async () => {
		const document = {
			...orchestration(
				[
					[
						{ id: "entry", kind: "entry", params: [] },
						echo("a"),
						spawn("x", { k: "${{ nodes.a.outputs.missing }}" }),
					],
					[{ id: "sub", kind: "subflow_entry", name: "S", params: [param("k")] }, echo("s1")],
				],
				[["x", "sub"]],
			),
			default_agent: "agent-a",
		};
		const runId = await api.triggerOk(await api.orchestrationWith(document, "spawn"));
		await agent.succeed(await agent.nextAssign(), { v: 1 });
		await eventually(async () => expect((await api.node(runId, "x")).status).toBe("failed"));
		const x = await api.node(runId, "x");
		expect(x.error?.kind).toBe("config_error");
		expect(x.error?.message).toContain("output 'missing' of nodes.a is missing");
		await agent.expectNoAssign();
		expect((await api.run(runId)).chains.map((c) => c.chain_id)).not.toContain("sub");
	});

	/** 依次完成一条链（a、c、e、f 成功，b 失败，d 被跳过），返回链实例的 ID。 */
	const finishedChain = async (): Promise<string> => {
		const id = await api.orchestrationWith(
			chain([
				{ id: "a" },
				{ id: "b" },
				{ id: "c", always: true },
				{ id: "d" },
				{ id: "e", always: true },
				{ id: "f", always: true },
			]),
		);
		const runId = await api.triggerOk(id);
		await agent.succeed(await agent.nextAssign(), { v: 1, w: "A" });
		await agent.fail(await agent.nextAssign(), "boom");
		await agent.succeed(await agent.nextAssign(), { v: null, w: "C" });
		await agent.succeed(await agent.nextAssign(), {});
		await agent.succeed(await agent.nextAssign(), { v: "F" });
		await agent.expectNoAssign();
		const [instance] = await queryRows<{ id: string }>(
			cp.database.url,
			"select id from chain_instances where run_id = $1",
			[runId],
		);
		return instance?.id as string;
	};

	it("每个位置的解析结果与预期一致", async () => {
		const chainId = await finishedChain();
		const outcome = (inputs: Record<string, unknown>, scope: ScopeCase): string => {
			try {
				const { earlierOutputs, always, over } = scope;
				const given = { params: {}, earlierOutputs, missingAsNull: always, over };
				const budget = new ResolveBudget(MAX_SERVER_MESSAGE_BYTES);
				return JSON.stringify({ value: resolveInputsIn(inputs, given, budget) });
			} catch (error) {
				if (!(error instanceof InvalidReferenceError)) throw error;
				return JSON.stringify({ error: error.message });
			}
		};

		const database = openDatabase(cp.database.url, () => {});
		try {
			let values = 0;
			let errors = 0;
			for (let index = 0; index <= NODES.length; index++) {
				const earlierIds = NODES.slice(0, index);
				for (const always of [false, true]) {
					for (const { inputs } of samples()) {
						const { expected, actual } = await database.db.transaction(async (tx) => {
							const model = await modelEarlierOutputs(tx, chainId, earlierIds, always);
							const loaded = await loadEarlierOutputs(
								tx,
								chainId,
								(id) => earlierIds.includes(id),
								inputs,
								always,
							);
							return {
								expected: outcome(inputs, { ...model, always }),
								actual: outcome(inputs, { ...loaded, always }),
							};
						});
						expect(actual, JSON.stringify([index, always, inputs])).toBe(expected);
						if (expected.startsWith('{"value"')) values++;
						else errors++;
					}
				}
			}
			expect(values).toBeGreaterThan(100);
			expect(errors).toBeGreaterThan(100);
		} finally {
			await database.close();
		}
	}, 120_000);

	it("每个位置取到的前面节点与预期一致", async () => {
		const chainId = await finishedChain();
		const rows = await queryRows<{ id: string; node_id: string }>(
			cp.database.url,
			"select id, node_id from tasks where chain_instance_id = $1 and status = 'success' and node_id <> 'entry'",
			[chainId],
		);
		const taskOf = new Map(rows.map((row) => [row.node_id, row.id]));
		expect([...taskOf.keys()].sort()).toEqual(Object.keys(SUCCEEDED));

		const queries: Array<{ sql: string; params: unknown[] }> = [];
		const pool = new CheckedPool({ connectionString: cp.database.url, max: 1 });
		pool.on("connect", (client) => {
			const send = client.query.bind(client) as (...args: unknown[]) => unknown;
			client.query = ((...args: unknown[]) => {
				const config = args[0] as string | { text?: string; values?: unknown[] };
				const sql = typeof config === "string" ? config : (config.text ?? "");
				const given = args[1] ?? (typeof config === "string" ? undefined : config.values);
				queries.push({ sql, params: Array.isArray(given) ? given : [] });
				return send(...args);
			}) as typeof client.query;
		});
		const db = databaseOn(pool);
		try {
			let checked = 0;
			for (let index = 0; index <= NODES.length; index++) {
				const earlierIds = NODES.slice(0, index);
				for (const always of [false, true]) {
					for (const sample of samples()) {
						const usedNodes = [...new Set(sample.uses.map(([node]) => node))];
						const wanted = earlierIds.filter((node) => usedNodes.includes(node));
						const done = wanted.filter((node) => node in SUCCEEDED);
						const present = always ? wanted : done;
						const label = JSON.stringify([index, always, sample.inputs]);
						// 期望的输出。
						const keysOf = (node: string): string[] =>
							sample.uses.filter(([used]) => used === node).map(([, key]) => key);
						const expectedOutputs = Object.fromEntries(
							present.map((node) => {
								const have = SUCCEEDED[node] ?? {};
								const keys = keysOf(node).filter((key) => Object.hasOwn(have, key));
								return [node, Object.fromEntries(keys.map((key) => [key, have[key]]))];
							}),
						);
						const counts: Record<string, Record<string, number>> = {};
						for (const [node, key] of sample.uses) {
							if (!earlierIds.includes(node)) continue;
							const keys = counts[node] ?? {};
							keys[key] = (keys[key] ?? 0) + 1;
							counts[node] = keys;
						}
						queries.length = 0;
						const loaded = await db.transaction((tx) =>
							loadEarlierOutputs(
								tx,
								chainId,
								(id) => earlierIds.includes(id),
								sample.inputs,
								always,
							),
						);
						expect(Object.fromEntries(loaded.earlierOutputs), label).toEqual(expectedOutputs);
						expect(Object.fromEntries(loaded.taskIds), label).toEqual(
							Object.fromEntries(done.map((node) => [node, taskOf.get(node)])),
						);
						expect(loaded.over, label).toBeUndefined();
						const reads = queries.filter((query) => query.sql.includes('from "tasks"'));
						expect(reads.length, label).toBe(wanted.length === 0 ? 0 : 1);
						const asked = reads.flatMap((read) =>
							read.params.filter((param) => typeof param === "string" && param.startsWith("{")),
						);
						expect(
							asked.map((param) => JSON.parse(param as string)),
							label,
						).toEqual(wanted.length === 0 ? [] : [counts]);
						checked++;
					}
				}
			}
			expect(checked).toBeGreaterThan(500);
		} finally {
			await pool.end();
		}
	}, 120_000);

	it("输入太大时这一步以配置错误失败", async () => {
		const text = "x".repeat(900_000);
		const refs = (times: number) =>
			Object.fromEntries(
				Array.from({ length: times }, (_, i) => [`n${i}`, "${{ nodes.a.outputs.v }}"]),
			);
		const id = await api.orchestrationWith(
			chain([
				{ id: "a" },
				{ id: "fits", inputs: refs(3) },
				// 同时有缺失的输出：先报输入太大。
				{ id: "big", inputs: { ...refs(5), bad: "${{ nodes.a.outputs.w }}" } },
			]),
			"package",
		);
		const runId = await api.triggerOk(id);
		await agent.succeed(await agent.nextAssign(), { v: text });
		const fits = await agent.nextAssign();
		expect(fits).toMatchObject({ nodeId: "fits" });
		expect(fits.inputs).toEqual({ n0: text, n1: text, n2: text });
		await agent.succeed(fits, {});
		await eventually(async () => expect((await api.node(runId, "big")).status).toBe("failed"));
		const big = await api.node(runId, "big");
		expect(big.error?.kind).toBe("config_error");
		expect(big.error?.message).toContain("输入太大");
		expect(big.error?.message).not.toContain("is missing");
		expect(big.error?.message).not.toContain("最大的几个");
		expect(big.error?.message).not.toContain("xxxx");
		await agent.expectNoAssign();
		const tasks = await queryRows<{ inputs: unknown }>(
			cp.database.url,
			"select inputs from tasks where run_id = $1 and node_id = 'big'",
			[runId],
		);
		expect(tasks).toEqual([{ inputs: null }]);

		const document = {
			...orchestration(
				[
					[
						{ id: "entry", kind: "entry", params: [] },
						echo("a"),
						spawn("x", { k: "${{ nodes.a.outputs.v }}".repeat(5) }),
					],
					[{ id: "sub", kind: "subflow_entry", name: "S", params: [param("k")] }, echo("s1")],
				],
				[["x", "sub"]],
			),
			default_agent: "agent-a",
		};
		const spawned = await api.triggerOk(await api.orchestrationWith(document, "spawn"));
		await agent.succeed(await agent.nextAssign(), { v: text });
		await eventually(async () => expect((await api.node(spawned, "x")).status).toBe("failed"));
		const x = await api.node(spawned, "x");
		expect(x.error?.kind).toBe("config_error");
		expect(x.error?.message).toContain("输入太大");
		expect(x.error?.message).not.toContain("最大的几个");
		await agent.expectNoAssign();
		expect((await api.run(spawned)).chains.map((c) => c.chain_id)).not.toContain("sub");

		const scope = {
			params: {},
			earlierOutputs: new Map(),
			over: "resolved",
		} satisfies EarlierScope;
		const budget = new ResolveBudget(MAX_SERVER_MESSAGE_BYTES);
		expect(() => resolveInputsIn({ v: 1 }, scope, budget)).toThrow(InputsTooLargeError);
	}, 60_000);

	it("前面节点的输出里有密钥：引用到的取到原值，没引用的节点不受影响", async () => {
		const token = "fake-token-8d21c5";
		const url = (value: string) => `https://x.test/?t=${value}`;
		const id = await api.orchestrationWith(
			chain(
				[
					{ id: "a", inputs: { text: "${{ params.token }}" } },
					{ id: "u", inputs: { text: "${{ params.token }}" } },
					{ id: "b", inputs: { text: "${{ nodes.a.outputs.v }}" } },
					{ id: "c", inputs: { n: "plain" } },
					{ id: "d", inputs: { x: "p ${{ nodes.u.outputs.v }}", y: "${{ nodes.a.outputs.w }}" } },
				],
				[param("token", { secret: true })],
			),
		);
		const runId = await api.triggerOk(id, { token });
		await agent.succeed(await agent.nextAssign(), { v: url(token), w: token });
		await agent.succeed(await agent.nextAssign(), { v: `u:${token}` });
		const b = await agent.nextAssign();
		expect(b.inputs).toEqual({ text: url(token) });
		await agent.succeed(b, {});
		const c = await agent.nextAssign();
		expect(c.inputs).toEqual({ n: "plain" });
		await agent.succeed(c, {});
		const d = await agent.nextAssign();
		expect(d.inputs).toEqual({ x: `p u:${token}`, y: token });
		const [stored] = await queryRows<{ outputs: Record<string, unknown> }>(
			cp.database.url,
			"select outputs from tasks where run_id = $1 and node_id = 'a'",
			[runId],
		);
		expect(stored?.outputs).toEqual({ v: url(SECRET_MASK), w: SECRET_MASK });
	});

	it("前面节点的输出里有密钥：装得下的输入照常派发", async () => {
		const token = "q";
		const text = token.repeat(150_000);
		const refs = manyRefs(5);
		const id = await api.orchestrationWith(
			chain(
				[{ id: "a" }, { id: "u" }, { id: "b", inputs: refs }],
				[param("token", { secret: true })],
			),
		);
		const runId = await api.triggerOk(id, { token });
		await agent.succeed(await agent.nextAssign(), { v: text });
		await agent.succeed(await agent.nextAssign(), { v: token });
		const b = await agent.nextAssign();
		expect(b).toMatchObject({ nodeId: "b" });
		expect(b.inputs).toEqual(Object.fromEntries(Object.keys(refs).map((key) => [key, text])));
		await agent.succeed(b, {});
		const [stored] = await queryRows<{ outputs: { v: string } }>(
			cp.database.url,
			"select outputs from tasks where run_id = $1 and node_id = 'a'",
			[runId],
		);
		expect(stored?.outputs.v).toBe(SECRET_MASK.repeat(text.length));
		expect((stored?.outputs.v.length ?? 0) * 5).toBeGreaterThan(MAX_SERVER_MESSAGE_BYTES);
	}, 60_000);

	it("前面节点的输出里有密钥：装得下的子流程输入照常派发", async () => {
		const token = "q";
		const text = token.repeat(150_000);
		const id = await api.orchestrationWith(
			orchestration(
				[
					[
						{ id: "entry", kind: "entry", params: [param("token", { secret: true })] },
						echo("a"),
						spawn("x", { k: "${{ nodes.a.outputs.v }}".repeat(5) }),
					],
					[
						{ id: "sub", kind: "subflow_entry", name: "S", params: [param("k")] },
						echo("s1", { k: "${{ params.k }}" }),
					],
				],
				[["x", "sub"]],
			),
			"spawn-secret",
		);
		const runId = await api.triggerOk(id, { token });
		await agent.succeed(await agent.nextAssign(), { v: text });
		const inner = await agent.nextAssign();
		expect(inner).toMatchObject({ nodeId: "s1" });
		expect(inner.inputs).toEqual({ k: text.repeat(5) });
		await agent.succeed(inner, {});
		await eventually(async () => expect((await api.run(runId)).status).toBe("success"));
		expect((await api.node(runId, "x")).status).toBe("success");
		const [stored] = await queryRows<{ outputs: { v: string } }>(
			cp.database.url,
			"select outputs from tasks where run_id = $1 and node_id = 'a'",
			[runId],
		);
		expect(stored?.outputs.v).toBe(SECRET_MASK.repeat(text.length));
		expect((stored?.outputs.v.length ?? 0) * 5).toBeGreaterThan(MAX_SERVER_MESSAGE_BYTES);
	}, 60_000);

	it("输入大小在上限两侧：两条派发出口都照常处理", async () => {
		const reference = "${{ nodes.a.outputs.v }}";
		const nodeInputs = manyRefs(5);
		const spawnInputs = { k: reference.repeat(5) };
		const nodeLength = largestFitting(nodeInputs);
		const spawnLength = largestFitting(spawnInputs);
		expect(nodeLength).toBeGreaterThan(100_000);
		expect(spawnLength).toBeGreaterThan(100_000);

		const nodeId = await api.orchestrationWith(
			chain([{ id: "a" }, { id: "edge", inputs: nodeInputs }]),
			"package",
		);
		const spawnId = await api.orchestrationWith(
			{
				...orchestration(
					[
						[{ id: "entry", kind: "entry", params: [] }, echo("a"), spawn("x", spawnInputs)],
						[{ id: "sub", kind: "subflow_entry", name: "S", params: [param("k")] }, echo("s1")],
					],
					[["x", "sub"]],
				),
				default_agent: "agent-a",
			},
			"spawn",
		);

		const fitsNode = await api.triggerOk(nodeId);
		await agent.succeed(await agent.nextAssign(), { v: "x".repeat(100_000) });
		const edge = await agent.nextAssign();
		expect(edge).toMatchObject({ nodeId: "edge" });
		await agent.succeed(edge, {});
		await eventually(async () => expect((await api.run(fitsNode)).status).toBe("success"));

		const edgeLimit = await api.triggerOk(nodeId);
		await agent.succeed(await agent.nextAssign(), { v: "x".repeat(nodeLength) });
		await eventually(async () => expect((await api.node(edgeLimit, "edge")).status).toBe("failed"));
		const atLimit = (await api.node(edgeLimit, "edge")).error;
		expect({ kind: atLimit?.kind, message: atLimit?.message }).toEqual({
			kind: "config_error",
			message: expect.stringContaining("派发消息"),
		});

		const overNode = await api.triggerOk(nodeId);
		await agent.succeed(await agent.nextAssign(), { v: "x".repeat(nodeLength + 1) });
		await eventually(async () => expect((await api.node(overNode, "edge")).status).toBe("failed"));
		expect((await api.node(overNode, "edge")).error?.message).toContain("输入太大");
		await agent.expectNoAssign();

		const fitsSpawn = await api.triggerOk(spawnId);
		await agent.succeed(await agent.nextAssign(), { v: "x".repeat(spawnLength) });
		await eventually(async () =>
			expect(["success", "failed"]).toContain((await api.node(fitsSpawn, "x")).status),
		);
		const spawned = await api.node(fitsSpawn, "x");
		expect({ status: spawned.status, message: spawned.error?.message }).toEqual({
			status: "success",
			message: undefined,
		});
		const inner = await agent.nextAssign();
		expect(inner).toMatchObject({ nodeId: "s1" });
		await agent.succeed(inner, {});
		await eventually(async () => expect((await api.run(fitsSpawn)).status).toBe("success"));

		const overSpawn = await api.triggerOk(spawnId);
		await agent.succeed(await agent.nextAssign(), { v: "x".repeat(spawnLength + 1) });
		await eventually(async () => expect((await api.node(overSpawn, "x")).status).toBe("failed"));
		expect((await api.node(overSpawn, "x")).error?.message).toContain("输入太大");
		await agent.expectNoAssign();
	}, 120_000);

	it("引用无效且输入太大：派发先报输入太大", async () => {
		const text = "x".repeat(900_000);
		const id = await api.orchestrationWith(
			chain([
				{ id: "a" },
				{ id: "first", inputs: { b: "${{ nodes.a.outputs.w }}", ...manyRefs(5) } },
			]),
			"package",
		);
		const [saved] = await queryRows<{ document: { nodes: Array<Record<string, unknown>> } }>(
			cp.database.url,
			"select document from orchestration_versions where orchestration_id = $1 and number = 1",
			[id],
		);
		const inputs = saved?.document.nodes.find((node) => node.id === "first")?.inputs as Record<
			string,
			unknown
		>;
		expect(Object.keys(inputs)[0]).toBe("b");
		const full = {
			params: {},
			earlierOutputs: new Map([["a", { v: text }]]),
			missingAsNull: false,
		};
		expect(() => resolveInputs(inputs, full, new ResolveBudget(MAX_SERVER_MESSAGE_BYTES))).toThrow(
			"is missing",
		);

		const runId = await api.triggerOk(id);
		await agent.succeed(await agent.nextAssign(), { v: text });
		await eventually(async () => expect((await api.node(runId, "first")).status).toBe("failed"));
		const message = (await api.node(runId, "first")).error?.message;
		expect(message).toContain("输入太大");
		expect(message).not.toContain("is missing");
		await agent.expectNoAssign();
	}, 60_000);

	it("输入太大又有引用的密钥已删：先报密钥已删除", async () => {
		const text = "x".repeat(900_000);
		await api.setSecret("db-password", "fake-ref-4c1d9e");
		const id = await api.orchestrationWith(
			chain(
				[{ id: "a" }, { id: "big", inputs: manyRefs(5) }],
				[param("token", { secret: true, secret_ref: "db-password" })],
			),
			"package",
		);
		const runId = await api.triggerOk(id);
		const first = await agent.nextAssign();
		await queryRows(cp.database.url, "delete from project_secrets where name = 'db-password'");
		await agent.succeed(first, { v: text });
		await eventually(async () => expect((await api.node(runId, "big")).status).toBe("failed"));
		const message = (await api.node(runId, "big")).error?.message;
		expect(message).toContain("已经删除");
		expect(message).not.toContain("输入太大");
		await agent.expectNoAssign();
	}, 60_000);
});
