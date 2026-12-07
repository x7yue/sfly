// 前面节点的输出：各种内容的取值。
import { randomUUID } from "node:crypto";
import {
	INPUT_TEMPLATE_MAX_CHARS,
	InputsTooLargeError,
	type InputsTooLargeReason,
	InvalidReferenceError,
	ResolveBudget,
} from "@sfly/orchestration";
import { MAX_SERVER_MESSAGE_BYTES } from "@sfly/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/database.js";
import { tasks } from "../src/db/schema.js";
import {
	type EarlierOutputs,
	loadEarlierOutputs,
	resolveInputsIn,
	TEXT_SIZE_FACTOR,
} from "../src/engine/earlier-outputs.js";
import { ApiClient } from "./support/api-client.js";
import { queryRows } from "./support/assign-size-fixture.js";
import { orchestration } from "./support/chains.js";
import { modelEarlierOutputs } from "./support/earlier-outputs-model.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const LIMIT = MAX_SERVER_MESSAGE_BYTES;
const ref = (node: string, key: string) => `\${{ nodes.${node}.outputs.${key} }}`;
const refsTo = (node: string, key: string, times: number) =>
	Array.from({ length: times }, () => ref(node, key));

interface Result {
	value?: string;
	error?: string;
}

function resolved(fn: () => unknown): Result {
	try {
		return { value: JSON.stringify(fn()) };
	} catch (error) {
		if (!(error instanceof InvalidReferenceError)) throw error;
		const kind = error instanceof InputsTooLargeError ? `too-large:${error.reason}` : "invalid";
		return { error: `${kind}:${error.message}` };
	}
}

interface Observation {
	loaded: EarlierOutputs;
	model: Result;
	actual: Result;
}

describe("前面节点的输出：取值", () => {
	let cp: TestControlPlane;
	let database: Database;
	let runId: string;
	let chain: string;
	const seeded = new Set<string>();

	beforeAll(async () => {
		cp = await startTestControlPlane();
		const api = new ApiClient(cp);
		const id = await api.orchestrationWith(
			orchestration([[{ id: "entry", kind: "entry", params: [] }]], []),
		);
		runId = await api.triggerOk(id);
		chain = (await api.run(runId)).chains[0]?.id as string;
		database = openDatabase(cp.database.url, () => {});
	}, 90_000);
	afterAll(async () => {
		await database?.close();
		await cp?.close();
	});

	async function seed(node: string, outputs: Record<string, unknown> | null): Promise<void> {
		seeded.add(node);
		await database.db.insert(tasks).values({
			id: randomUUID(),
			runId,
			chainInstanceId: chain,
			nodeId: node,
			attempt: 1,
			projectId: "default" as never,
			status: "success",
			queuedAt: new Date(),
			...(outputs === null ? {} : { outputs }),
		});
	}
	async function clear(): Promise<void> {
		await queryRows(cp.database.url, "delete from tasks where chain_instance_id = $1", [chain]);
		seeded.clear();
	}

	/** 两种作用域下的解析结果。 */
	async function observe(
		inputs: Record<string, unknown>,
		options: { limit?: number; always?: boolean } = {},
	): Promise<Observation> {
		const { limit = LIMIT, always = false } = options;
		const earlierIds = [...seeded, "ghost"];
		const { model, loaded } = await database.db.transaction(async (tx) => ({
			model: await modelEarlierOutputs(tx, chain, earlierIds, always),
			loaded: await loadEarlierOutputs(tx, chain, earlierIds, inputs, always, limit),
		}));
		const run = (
			earlierOutputs: Map<string, Record<string, unknown>>,
			over?: InputsTooLargeReason,
		): Result =>
			resolved(() =>
				resolveInputsIn(
					inputs,
					{ params: {}, earlierOutputs, missingAsNull: always, over },
					new ResolveBudget(limit),
				),
			);
		return {
			loaded,
			model: run(model.earlierOutputs),
			actual: run(loaded.earlierOutputs, loaded.over),
		};
	}

	/** 两种作用域下的解析结果一致。 */
	async function same(
		inputs: Record<string, unknown>,
		options?: { limit?: number; always?: boolean },
	) {
		const seen = await observe(inputs, options);
		expect(seen.actual).toEqual(seen.model);
		return seen;
	}

	it("读取前面节点的输出时结果正确 (i)", async () => {
		await clear();
		const nodes = 30;
		const keys = 30;
		for (let n = 0; n < nodes; n++) {
			const out: Record<string, unknown> = {};
			for (let k = 0; k < keys; k++) out[`k${k}`] = [1, true, null, "s", 0.5][k % 5];
			await seed(`n${n}`, out);
		}
		const inputs = {
			a: Array.from({ length: nodes }, (_, n) =>
				Array.from({ length: keys }, (_, k) => ref(`n${n}`, `k${k}`)),
			),
		};
		const fits = await same(inputs, { limit: 10_000 });
		expect(fits.actual.value).toBeDefined();
		expect(fits.loaded.over).toBeUndefined();
		for (let n = 0; n < nodes; n++) {
			expect(Object.keys(fits.loaded.earlierOutputs.get(`n${n}`) ?? {})).toHaveLength(keys);
		}
		const small = await same(inputs, { limit: 1_500 });
		expect(small.loaded.over).toBe("resolved");
		expect(small.loaded.earlierOutputs.size).toBe(0);
		expect(small.actual.error).toMatch(/^too-large:resolved/);
	}, 120_000);

	it("读取前面节点的输出时结果正确 (ii)", async () => {
		await clear();
		await seed("n0", { text: "x".repeat(1000), one: 1, flag: true, none: null });
		const many = (key: string, times: number) => ({ a: refsTo("n0", key, times) });
		const within = await same(many("text", 50), { limit: 100_000 });
		expect(within.loaded.over).toBeUndefined();
		for (const [key, times, limit] of [
			["text", 50, 30_000],
			["one", 300, 200],
			["flag", 60, 200],
			["none", 60, 200],
		] as const) {
			const seen = await same(many(key, times), { limit });
			expect(seen.loaded.over, key).toBe("resolved");
			expect(seen.actual.error, key).toMatch(/^too-large:resolved/);
		}
		const ok = await same(many("one", 300), { limit: 10_000 });
		expect(ok.loaded.over).toBeUndefined();
	}, 60_000);

	it("读取前面节点的输出时结果正确 (iii)", async () => {
		await clear();
		await seed("n0", { k: 1 });
		await queryRows(
			cp.database.url,
			`update tasks set outputs = '{"__proto__": 1, "constructor": 2, "toString": 3, "hasOwnProperty": 4, "a-b": 6, "é": "x", "nested": {"__proto__": 1}}'::jsonb where chain_instance_id = $1 and node_id = 'n0'`,
			[chain],
		);
		const special = [
			"__proto__",
			"constructor",
			"toString",
			"hasOwnProperty",
			"a-b",
			"é",
			"nested",
		];
		for (const key of [...special, "missing"]) {
			for (const always of [false, true]) {
				const seen = await same({ v: ref("n0", key), e: `p ${ref("n0", key)} q` }, { always });
				expect(seen.loaded.over).toBeUndefined();
			}
		}
		const all = await same({ v: special.map((key) => ref("n0", key)) });
		expect(all.actual.value).toBe(all.model.value);
		const taken = (await observe({ v: ref("n0", "__proto__") })).loaded.earlierOutputs.get("n0");
		expect(Object.hasOwn(taken ?? {}, "__proto__")).toBe(true);
		expect(Object.getPrototypeOf(taken)).toBe(Object.prototype);

		// 特殊的键名按没有这个键处理。
		const unstorable = ["a\u0000b", "\ud800", "x\udc00y", "ok\ud800"];
		await seed("n1", { k: 1 });
		await seed("n2", null);
		for (const key of unstorable) {
			for (const always of [false, true]) {
				const inputs = {
					a: ref("n0", key),
					b: `p ${ref("n1", key)}`,
					c: ref("n2", key),
					d: ref("n1", "k"),
				};
				const seen = await same(inputs, { always });
				expect(seen.loaded.over).toBeUndefined();
				expect(seen.loaded.taskIds.get("n2")).toBeDefined();
			}
		}
	}, 60_000);

	it("缺少的值按原来的规则处理 (i)", async () => {
		await clear();
		await seed("none", null);
		await seed("empty", {});
		await seed("jnull", { k: null });
		await seed("full", { k: 1 });
		for (const always of [false, true]) {
			for (const node of ["none", "empty", "jnull", "full", "ghost"]) {
				const whole = await same({ v: ref(node, "k") }, { always });
				const embedded = await same({ v: `a ${ref(node, "k")}` }, { always });
				expect(whole.loaded.over ?? embedded.loaded.over).toBeUndefined();
			}
		}
		const jnull = await same({ v: ref("jnull", "k") });
		expect(jnull.actual.value).toBe('{"v":null}');
		const none = await same({ v: ref("none", "k") });
		expect(none.actual.error).toContain("is missing");
		const filled = await same({ v: ref("none", "k") }, { always: true });
		expect(filled.actual.value).toBe('{"v":null}');
	}, 60_000);

	it("缺少的值按原来的规则处理 (ii)", async () => {
		await clear();
		await seed("none", null);
		await seed("empty", {});
		await seed("other", { x: 1 });
		for (const node of ["none", "empty", "other"]) {
			for (const always of [false, true]) {
				const seen = await same({ v: refsTo(node, "k", 6000) }, { limit: 20_000, always });
				expect(seen.loaded.over, `${node} ${always}`).toBeUndefined();
			}
		}
	}, 60_000);

	it("输入太大时这一步以配置错误失败 (i)", async () => {
		await clear();
		await seed("n0", { k: 1 });
		const longText = "x".repeat(INPUT_TEMPLATE_MAX_CHARS + 1);
		const inputs: Array<Record<string, unknown>> = [
			{ v: ref("n0", "k"), w: longText },
			{ v: ref("n0", "k"), [longText]: 1 },
			{ [longText]: 1 },
		];
		for (const input of inputs) {
			const seen = await same(input);
			expect(seen.loaded.over).toBe("template");
			expect(seen.loaded.earlierOutputs.size).toBe(0);
			expect(seen.actual.error).toMatch(/^too-large:template/);
		}
		const room = INPUT_TEMPLATE_MAX_CHARS - 2 - ref("n0", "k").length;
		const fits = await same({ v: ref("n0", "k"), w: "x".repeat(room) });
		expect(fits.loaded.over).toBeUndefined();
	}, 60_000);

	it("读取前面节点的输出时结果正确 (iv)", async () => {
		await clear();
		await seed("n0", { s: "y".repeat(10_000) });
		const times = (count: number) => ({ v: refsTo("n0", "s", count) });
		const three = await same(times(3), { limit: 40_000 });
		expect(three.loaded.over).toBeUndefined();
		expect(three.actual.value).toBeDefined();
		const four = await same(times(4), { limit: 40_000 });
		expect(four.actual.error).toMatch(/^too-large:resolved/);
		const five = await same(times(5), { limit: 40_000 });
		expect(five.loaded.over).toBe("resolved");
	}, 60_000);

	it("读取前面节点的输出时结果正确 (v)", async () => {
		await clear();
		const keys = 2000;
		const out: Record<string, unknown> = {};
		for (let k = 0; k < keys; k++) out[`k${k}`] = `${k}`.repeat(4).padEnd(40, "z");
		await seed("n0", out);
		const every = await same({ v: Array.from({ length: keys }, (_, k) => ref("n0", `k${k}`)) });
		expect(every.loaded.over).toBeUndefined();
		expect(Object.keys(every.loaded.earlierOutputs.get("n0") ?? {})).toHaveLength(keys);
		const few = await same({ v: Array.from({ length: 10 }, (_, k) => ref("n0", `k${k}`)) });
		expect(Object.keys(few.loaded.earlierOutputs.get("n0") ?? {})).toHaveLength(10);
	}, 120_000);

	it("读取前面节点的输出时结果正确 (vi)", async () => {
		await clear();
		const nodes = 20;
		for (let n = 0; n < nodes; n++) {
			const out: Record<string, unknown> = {};
			for (let k = 0; k < 20; k++) out[`k${k}`] = `${n}-${k}-`.repeat(1000);
			await seed(`n${n}`, out);
		}
		const seen = await same({ v: Array.from({ length: nodes }, (_, n) => ref(`n${n}`, "k3")) });
		expect(seen.loaded.over).toBeUndefined();
		for (let n = 0; n < nodes; n++) {
			expect(Object.keys(seen.loaded.earlierOutputs.get(`n${n}`) ?? {})).toEqual(["k3"]);
		}
	}, 120_000);

	it("读取前面节点的输出时结果正确 (vii)", async () => {
		await clear();
		await seed("n0", {
			exp: Array.from({ length: 20_000 }, () => 5e-324),
			ones: Array.from({ length: 5000 }, () => 1),
		});
		const exp = await same({ v: ref("n0", "exp") }, { limit: 100_000 });
		expect(exp.loaded.over).toBe("resolved");
		const ones = await same(
			{ v: Array.from({ length: 30 }, () => ref("n0", "ones")) },
			{ limit: 100_000 },
		);
		expect(ones.loaded.over).toBe("resolved");
		const one = await same({ v: ref("n0", "ones") }, { limit: 100_000 });
		expect(one.loaded.over).toBeUndefined();
	}, 120_000);

	it("能成功的输入照常处理", async () => {
		await clear();
		const limit = 50_000;
		const count = 1100;
		await seed("n0", { exp: Array.from({ length: count }, () => 5e-324) });
		const seen = await same({ v: ref("n0", "exp") }, { limit });
		expect(seen.loaded.over).toBeUndefined();
		expect(seen.actual.value).toBeDefined();
		const [text] = await queryRows<{ size: string }>(
			cp.database.url,
			"select octet_length((outputs -> 'exp')::text)::text as size from tasks where chain_instance_id = $1 and node_id = 'n0'",
			[chain],
		);
		expect(Number(text?.size)).toBeLessThan(TEXT_SIZE_FACTOR * limit);
	}, 120_000);

	it("输入太大时这一步以配置错误失败 (ii)", async () => {
		await clear();
		const limit = 50_000;
		const count = 1400;
		await seed("n0", { exp: Array.from({ length: count }, () => 5e-324) });
		const seen = await observe({ v: ref("n0", "exp") }, { limit });
		expect(seen.loaded.over).toBe("resolved");
		expect(seen.loaded.earlierOutputs.size).toBe(0);
		expect(seen.actual.error).toMatch(/^too-large:resolved/);
		const [text] = await queryRows<{ size: string }>(
			cp.database.url,
			"select octet_length((outputs -> 'exp')::text)::text as size from tasks where chain_instance_id = $1 and node_id = 'n0'",
			[chain],
		);
		expect(Number(text?.size)).toBeGreaterThan(TEXT_SIZE_FACTOR * limit);
	}, 120_000);
});
