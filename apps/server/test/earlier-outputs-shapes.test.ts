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
import { recordStatements, type Statement } from "./support/statement-rows.js";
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
	/** 读取前面节点的输出的那条语句。 */
	main: Statement[];
	/** 碰了 tasks 的语句。 */
	reads: Statement[];
}

/** 语句返回的列的位置。 */
const OVER = 0;
const VALUE = 5;

/** 核对这条语句真实返回的行。 */
function checkRows(statement: Statement, over: boolean, limit: number): void {
	if (over) {
		expect(statement.rows).toHaveLength(1);
		expect(statement.rows[0]?.[OVER]).toBe(true);
		expect(statement.rows[0]?.slice(1).every((cell) => cell === null)).toBe(true);
		return;
	}
	expect(statement.rows.every((row) => row[OVER] === false)).toBe(true);
	const values = statement.rows.map((row) => Buffer.byteLength(String(row[VALUE] ?? "")));
	const bytes = values.reduce((sum, size) => sum + size, 0);
	expect(bytes).toBeLessThanOrEqual(TEXT_SIZE_FACTOR * limit);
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

	async function seed(node: string, outputs: Record<string, unknown> | null): Promise<string> {
		seeded.add(node);
		const id = randomUUID();
		await database.db.insert(tasks).values({
			id,
			runId,
			chainInstanceId: chain,
			nodeId: node,
			attempt: 1,
			projectId: "default" as never,
			status: "success",
			queuedAt: new Date(),
			...(outputs === null ? {} : { outputs }),
		});
		return id;
	}
	async function clear(): Promise<void> {
		await queryRows(cp.database.url, "delete from tasks where chain_instance_id = $1", [chain]);
		seeded.clear();
	}

	/** 两种作用域下的解析结果。 */
	async function observe(
		inputs: Record<string, unknown>,
		options: { limit?: number; always?: boolean; copied?: ReadonlySet<string> } = {},
	): Promise<Observation> {
		const { limit = LIMIT, always = false, copied } = options;
		const earlierIds = [...seeded, "ghost"];
		const { model, loaded, statements } = await database.db.transaction(async (tx) => {
			const model = await modelEarlierOutputs(tx, chain, earlierIds, always);
			const read = await recordStatements(() =>
				loadEarlierOutputs(tx, chain, (id) => earlierIds.includes(id), inputs, always, {
					limit,
					copied,
				}),
			);
			return { model, loaded: read.value, statements: read.statements };
		});
		const mine = statements.filter((statement) => statement.values.includes(chain));
		const main = mine.filter((statement) => statement.text.includes("jsonb_each_text("));
		const reads = mine.filter((statement) => statement.text.includes('"tasks"'));
		for (const statement of main) checkRows(statement, loaded.over === "resolved", limit);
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
			main,
			reads,
		};
	}

	/** 两种作用域下的解析结果一致。 */
	async function same(
		inputs: Record<string, unknown>,
		options?: { limit?: number; always?: boolean; copied?: ReadonlySet<string> },
	) {
		const seen = await observe(inputs, options);
		expect(seen.actual).toEqual(seen.model);
		expect(seen.main.length).toBeLessThanOrEqual(1);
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
		expect(fits.main).toHaveLength(1);
		for (let n = 0; n < nodes; n++) {
			expect(Object.keys(fits.loaded.earlierOutputs.get(`n${n}`) ?? {})).toHaveLength(keys);
		}
		const small = await same(inputs, { limit: 1_500 });
		expect(small.loaded.over).toBe("resolved");
		expect(small.main).toHaveLength(1);
		expect(small.loaded.earlierOutputs.size).toBe(0);
		expect(small.actual.error).toMatch(/^too-large:resolved/);
	}, 120_000);

	it("读取前面节点的输出时结果正确 (ii)", async () => {
		await clear();
		await seed("n0", { text: "x".repeat(1000), one: 1, flag: true, none: null });
		const many = (key: string, times: number) => ({ a: refsTo("n0", key, times) });
		const within = await same(many("text", 50), { limit: 100_000 });
		expect(within.loaded.over).toBeUndefined();
		expect(within.main).toHaveLength(1);
		for (const [key, times, limit] of [
			["text", 50, 30_000],
			["one", 300, 200],
			["flag", 60, 200],
			["none", 60, 200],
		] as const) {
			const seen = await same(many(key, times), { limit });
			expect(seen.loaded.over, key).toBe("resolved");
			expect(seen.main, key).toHaveLength(1);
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
			expect(seen.main).toHaveLength(0);
			expect(seen.reads).toHaveLength(0);
			expect(seen.loaded.earlierOutputs.size).toBe(0);
			expect(seen.actual.error).toMatch(/^too-large:template/);
		}
		const room = INPUT_TEMPLATE_MAX_CHARS - 2 - ref("n0", "k").length;
		const fits = await same({ v: ref("n0", "k"), w: "x".repeat(room) });
		expect(fits.loaded.over).toBeUndefined();
		expect(fits.main).toHaveLength(1);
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
		expect(five.main).toHaveLength(1);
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
		expect(seen.main).toHaveLength(1);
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
		expect(seen.main).toHaveLength(1);
		expect(seen.model.value).toBeDefined();
		expect(seen.loaded.earlierOutputs.size).toBe(0);
		expect(seen.actual.error).toMatch(/^too-large:resolved/);
		const [text] = await queryRows<{ size: string }>(
			cp.database.url,
			"select octet_length((outputs -> 'exp')::text)::text as size from tasks where chain_instance_id = $1 and node_id = 'n0'",
			[chain],
		);
		expect(Number(text?.size)).toBeGreaterThan(TEXT_SIZE_FACTOR * limit);
	}, 120_000);

	it("输入太大的判断恰好在上限上", async () => {
		await clear();
		const length = 1000;
		const times = 4;
		await seed("n0", { s: "y".repeat(length) });
		const inputs = { v: refsTo("n0", "s", times) };
		const exact = await same(inputs, { limit: times * length });
		expect(exact.loaded.over).toBeUndefined();
		expect(exact.main).toHaveLength(1);
		const over = await observe(inputs, { limit: times * length - 1 });
		expect(over.loaded.over).toBe("resolved");
		expect(over.main).toHaveLength(1);

		const count = 100;
		const textSizeOf = async (exp: string): Promise<number> => {
			await clear();
			await seed("n0", { exp: [1] });
			await queryRows(
				cp.database.url,
				"update tasks set outputs = jsonb_build_object('exp', $2::jsonb) where chain_instance_id = $1 and node_id = 'n0'",
				[chain, exp],
			);
			const [text] = await queryRows<{ size: string }>(
				cp.database.url,
				"select octet_length((outputs -> 'exp')::text)::text as size from tasks where chain_instance_id = $1 and node_id = 'n0'",
				[chain],
			);
			return Number(text?.size);
		};
		const tiny = Array.from({ length: count }, () => "5e-324");
		const size = await textSizeOf(`[${tiny.join(",")}]`);
		expect(size % TEXT_SIZE_FACTOR).toBe(0);
		const limit = size / TEXT_SIZE_FACTOR;
		const atLimit = await observe({ v: ref("n0", "exp") }, { limit });
		expect(atLimit.loaded.over).toBeUndefined();
		expect(atLimit.main).toHaveLength(1);

		const larger = await textSizeOf(`[${[...tiny.slice(1), "5e-325"].join(",")}]`);
		expect(larger).toBe(size + 1);
		const overBy = await observe({ v: ref("n0", "exp") }, { limit });
		expect(overBy.loaded.over).toBe("resolved");
		expect(overBy.main).toHaveLength(1);
	}, 60_000);

	it("真实解析的上限：恰好装得下和刚好装不下", async () => {
		await clear();
		await seed("n0", { s: "y".repeat(1000) });
		const shapesOf = [
			{ v: refsTo("n0", "s", 3) },
			{ v: `p ${refsTo("n0", "s", 3).join(" ")}` },
			{ a: ref("n0", "s"), b: [ref("n0", "s"), { c: ref("n0", "s") }] },
		];
		for (const inputs of shapesOf) {
			const first = await observe(inputs);
			let low = 0;
			let high = LIMIT;
			while (low < high) {
				const mid = Math.floor((low + high) / 2);
				const fitsAt = resolved(() =>
					resolveInputsIn(
						inputs,
						{ params: {}, earlierOutputs: first.loaded.earlierOutputs, missingAsNull: false },
						new ResolveBudget(mid),
					),
				).value;
				if (fitsAt === undefined) low = mid + 1;
				else high = mid;
			}
			const fits = await same(inputs, { limit: low });
			expect(fits.actual.value).toBeDefined();
			expect(fits.loaded.over).toBeUndefined();
			const less = await same(inputs, { limit: low - 1 });
			expect(less.actual.error).toMatch(/^too-large:resolved/);
			expect(less.loaded.over).toBeUndefined();
		}
	}, 60_000);

	it("读取前面节点的输出时返回的行", async () => {
		await clear();
		const n0 = await seed("n0", { a: 1, b: "s", c: null });
		const n1 = await seed("n1", { a: "t" });
		const n2 = await seed("n2", null);
		await seed("n3", { a: "unused" });
		const inputs = {
			x: [ref("n0", "a"), ref("n0", "b"), ref("n0", "a")],
			y: `p ${ref("n0", "c")} ${ref("n1", "a")}`,
			z: [ref("n1", "zz"), ref("n2", "a")],
		};
		const seen = await observe(inputs, { always: true });
		expect(seen.loaded.over).toBeUndefined();
		expect(seen.main).toHaveLength(1);
		const rows = [...(seen.main[0]?.rows ?? [])].sort((p, q) =>
			`${p[2]}/${p[3]}` < `${q[2]}/${q[3]}` ? -1 : 1,
		);
		expect(rows).toEqual([
			[false, n0, "n0", "a", true, "1"],
			[false, n0, "n0", "b", true, '"s"'],
			[false, n0, "n0", "c", true, "null"],
			[false, n1, "n1", "a", true, '"t"'],
			[false, n1, "n1", "zz", false, null],
			[false, n2, "n2", "a", false, null],
		]);
		const bytes = rows.reduce((sum, row) => sum + Buffer.byteLength(String(row[VALUE] ?? "")), 0);
		expect(bytes).toBe(1 + 3 + 4 + 3);
	}, 60_000);

	it("有副本的任务照常处理", async () => {
		await clear();
		const copied = await seed("n0", { s: "y".repeat(5000) });
		const other = await seed("n1", { s: "z".repeat(5000) });
		const inputs = { v: refsTo("n0", "s", 5) };
		const limit = 1000;
		const full = await observe(inputs, { limit });
		expect(full.loaded.over).toBe("resolved");

		const held = await observe(inputs, { limit, copied: new Set([copied]) });
		expect(held.loaded.over).toBeUndefined();
		expect(held.main).toHaveLength(1);
		expect(held.main[0]?.rows.every((row) => row[VALUE] === null)).toBe(true);
		expect(held.loaded.earlierOutputs.get("n0")).toEqual({});
		expect(held.loaded.taskIds.get("n0")).toBe(copied);

		const unrelated = await observe(inputs, { limit, copied: new Set([other, randomUUID()]) });
		expect(unrelated.loaded.over).toBe("resolved");
		const fine = await same({ v: ref("n0", "s") }, { copied: new Set([other]) });
		expect(fine.loaded.over).toBeUndefined();
		expect(fine.loaded.earlierOutputs.get("n0")).toEqual({ s: "y".repeat(5000) });
	}, 60_000);
});
