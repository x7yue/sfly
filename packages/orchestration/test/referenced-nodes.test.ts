import { describe, expect, it, vi } from "vitest";
import {
	INPUT_TEMPLATE_MAX_CHARS,
	InputsTooLargeError,
	InvalidReferenceError,
	ResolveBudget,
	type ResolveScope,
	referencedNodeIds,
	referencedOutputKeys,
	resolveInputs,
} from "../src/index.js";
import { everyShortInput, randomInputs } from "./support/reference-inputs.js";

const scan = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/reference-scan.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/reference-scan.js")>();
	return {
		...original,
		findReferences: (text: string) => {
			scan.calls++;
			return original.findReferences(text);
		},
	};
});

// 输入里引用到的节点。

const ids = (inputs: unknown, limit?: number): string[] =>
	[...referencedNodeIds(inputs, limit)].sort();

class Asked extends Map<string, Record<string, unknown>> {
	readonly ids = new Set<string>();
	readonly looked = new Map<string, Map<string, number>>();
	readonly known: ReadonlySet<string> | undefined;
	constructor(known?: ReadonlySet<string>) {
		super();
		this.known = known;
	}
	override get(id: string): Record<string, unknown> | undefined {
		this.ids.add(id);
		if (this.known !== undefined && !this.known.has(id)) return undefined;
		const keys = this.looked.get(id) ?? new Map<string, number>();
		this.looked.set(id, keys);
		return new Proxy(
			{},
			{
				getOwnPropertyDescriptor: (_target, key) => {
					if (typeof key === "string") keys.set(key, (keys.get(key) ?? 0) + 1);
					return undefined;
				},
			},
		);
	}
}

function resolveAsked(
	inputs: Record<string, unknown>,
	limit = INPUT_TEMPLATE_MAX_CHARS,
	known?: ReadonlySet<string>,
): {
	ids: Set<string>;
	looked: Map<string, Map<string, number>>;
	error: Error | undefined;
} {
	const earlierOutputs = new Asked(known);
	const params = new Proxy(
		{},
		{
			getOwnPropertyDescriptor: () => ({ value: "p", enumerable: true, configurable: true }),
			get: () => "p",
		},
	);
	const scope: ResolveScope = { params, earlierOutputs, missingAsNull: true, runState: {} };
	let failed: Error | undefined;
	try {
		resolveInputs(inputs, scope, new ResolveBudget(1 << 26, { templateLimit: limit }));
	} catch (error) {
		if (!(error instanceof InvalidReferenceError)) throw error;
		failed = error;
	}
	return { ids: earlierOutputs.ids, looked: earlierOutputs.looked, error: failed };
}

const KNOWN: ReadonlySet<string> = new Set(["a", "b", "c", "d"]);

/** 排好序方便比较。 */
const flat = (nodes: Map<string, Map<string, number>>): string[] =>
	[...nodes].flatMap(([node, keys]) => [...keys].map(([key, n]) => `${node}.${key}=${n}`)).sort();

/** 存在的前面节点是 `nodes` 时的解析结果：值，或错误的类型和说明。 */
function outcome(inputs: Record<string, unknown>, nodes: Iterable<string>, limit: number): string {
	const earlierOutputs = new Map([...nodes].map((id) => [id, { k: `out-${id}` }]));
	const scope: ResolveScope = { params: {}, earlierOutputs, missingAsNull: true, runState: {} };
	try {
		const budget = new ResolveBudget(1 << 26, { templateLimit: limit });
		return JSON.stringify({ value: resolveInputs(inputs, scope, budget) });
	} catch (error) {
		if (!(error instanceof InvalidReferenceError)) throw error;
		return `${error.constructor.name}: ${error.message}`;
	}
}

function check(inputs: Record<string, unknown>, limit: number, known: ReadonlySet<string> = KNOWN) {
	scan.calls = 0;
	const listed = referencedNodeIds(inputs, limit);
	const scanned = scan.calls;
	const asked = resolveAsked(inputs, limit, known);
	for (const id of asked.ids) expect(listed.has(id), `${id} ${limit}`).toBe(true);
	const given = [...known].filter((id) => listed.has(id));
	expect(outcome(inputs, given, limit), JSON.stringify([limit, inputs])).toBe(
		outcome(inputs, known, limit),
	);
	return { listed: [...listed].sort(), asked: [...asked.ids].sort(), error: asked.error, scanned };
}

const ref = (id: string): string => `\${{ nodes.${id}.outputs.k }}`;
const embedded = (id: string): string => `p ${ref(id)}`;

const FRAGMENTS = [
	"${{",
	"}}",
	" ",
	"\n",
	"a",
	"nodes.a.outputs.k",
	"nodes.b.outputs.x",
	"params.p",
	"run.state",
];

/** 同一段文字放进不同形状的输入里。 */
function shapes(text: string): Array<Record<string, unknown>> {
	return [
		{ v: text },
		{ v: [text, 1, null] },
		{ v: { k: [{ k: text }] } },
		{ v: [[text], [text, text]] },
	];
}

describe("输入里引用到的节点", () => {
	it("列出输入里引用到的节点 (i)", () => {
		expect(ids({ v: "${{ nodes.a.outputs.k }}" })).toEqual(["a"]);
		const several = "x ${{ nodes.a.outputs.k }} y ${{ nodes.b.outputs.k }} ${{nodes.a.outputs.z}}";
		expect(ids({ v: several })).toEqual(["a", "b"]);
		const nested = ["${{ nodes.c.outputs.k }}", { w: ["${{ nodes.d.outputs.k }}-1"] }];
		expect(ids({ v: nested })).toEqual(["c", "d"]);
		const others = { v: "${{ params.a }}", w: "${{ run.state }}", x: 1, y: true, z: null };
		expect(ids(others)).toEqual([]);
		expect(ids({ "${{ nodes.a.outputs.k }}": "x" })).toEqual([]);
		expect(ids({ v: "${{ nodes.a.outputs.k }} y }}" })).toEqual(["a"]);
		expect(ids({ v: "${{ nodes.__proto__.outputs.constructor }}" })).toEqual(["__proto__"]);
	});

	it("列出输入里引用到的节点和键 (i)", () => {
		const keys = (inputs: unknown): string[] => flat(referencedOutputKeys(inputs).nodes);
		expect(keys({ v: "${{ nodes.a.outputs.k }}" })).toEqual(["a.k=1"]);
		const several = "x ${{ nodes.a.outputs.k }} y ${{ nodes.b.outputs.k }} ${{nodes.a.outputs.z}}";
		expect(keys({ v: several })).toEqual(["a.k=1", "a.z=1", "b.k=1"]);
		const nested = ["${{ nodes.c.outputs.k }}", { w: ["${{ nodes.c.outputs.m }}-1"] }];
		expect(keys({ v: nested })).toEqual(["c.k=1", "c.m=1"]);
		expect(keys({ v: "${{ params.a }}", w: "${{ run.state }}", x: 1, y: null })).toEqual([]);
		expect(keys({ "${{ nodes.a.outputs.k }}": "x" })).toEqual([]);
		const special = ["__proto__", "constructor", "toString", "a-b", "é"];
		const text = special.map((key) => `\${{ nodes.n.outputs.${key} }}`);
		expect(keys({ v: text })).toEqual(special.map((key) => `n.${key}=1`).sort());
		expect(referencedOutputKeys({ v: "${{ nodes.a.outputs.k }}" }).over).toBeUndefined();
	});

	it("列出输入里引用到的节点和键 (ii)", () => {
		let compared = 0;
		let resolved = 0;
		const check = (text: string): void => {
			for (const input of shapes(text)) {
				const wanted = referencedOutputKeys(input);
				const asked = resolveAsked(input);
				const label = JSON.stringify(input);
				expect([...wanted.nodes.keys()].sort(), label).toEqual(
					[...referencedNodeIds(input)].sort(),
				);
				for (const [node, keys] of asked.looked) {
					for (const key of keys.keys()) {
						expect(wanted.nodes.get(node)?.has(key), `${label} ${node}.${key}`).toBe(true);
					}
				}
				if (asked.error === undefined) {
					const keysOf = (nodes: Map<string, Map<string, number>>): string[] =>
						flat(nodes).map((entry) => entry.slice(0, entry.lastIndexOf("=")));
					expect(keysOf(wanted.nodes), label).toEqual(keysOf(asked.looked));
					for (const [node, keys] of wanted.nodes) {
						for (const [key, count] of keys) {
							const lookups = asked.looked.get(node)?.get(key) ?? 0;
							expect(lookups, `${label} ${node}.${key}`).toBeGreaterThanOrEqual(count);
						}
					}
					resolved++;
				}
				compared++;
			}
		};
		for (const text of everyShortInput(5, FRAGMENTS)) check(text);
		for (const text of randomInputs(3000, FRAGMENTS)) check(text);
		const same = Array.from({ length: 7 }, () => ref("a"));
		expect(flat(referencedOutputKeys({ v: same }).nodes)).toEqual(["a.k=7"]);
		const inline = `${ref("a")} and ${ref("a")}, ${ref("a")} ${ref("b")}`;
		expect(flat(referencedOutputKeys({ v: inline }).nodes)).toEqual(["a.k=3", "b.k=1"]);
		expect(compared).toBeGreaterThan(100_000);
		expect(resolved).toBeGreaterThan(10_000);
	}, 60_000);

	it("不合法的引用", () => {
		const bad = [
			"${{ nodes.a.outputs }}",
			"${{ nodes.a.outputs.x.y }}",
			"${{ nodes.a b.outputs.x }}",
			"${{ nodes..outputs.k }}",
			"${{ nodes.a.output.k }}",
			"${{ }}",
			"${{",
			"nodes.a.outputs.k",
		];
		for (const text of bad) expect(ids({ v: text })).toEqual([]);
	});

	it("列出输入里引用到的节点 (ii)", () => {
		let compared = 0;
		let resolved = 0;
		const check = (text: string): void => {
			for (const input of shapes(text)) {
				const wanted = referencedNodeIds(input);
				const asked = resolveAsked(input);
				for (const id of asked.ids) expect(wanted.has(id), JSON.stringify(input)).toBe(true);
				if (asked.error === undefined) {
					expect([...wanted].sort(), JSON.stringify(input)).toEqual([...asked.ids].sort());
					resolved++;
				}
				compared++;
			}
		};
		for (const text of everyShortInput(5, FRAGMENTS)) check(text);
		for (const text of randomInputs(3000, FRAGMENTS)) check(text);
		expect(compared).toBeGreaterThan(100_000);
		expect(resolved).toBeGreaterThan(10_000);
	}, 60_000);

	it("复杂的输入照常处理 (i)", () => {
		let deep: unknown = "${{ nodes.deep.outputs.k }}";
		for (let i = 0; i < 50_000; i++) deep = i % 2 === 0 ? [deep] : { v: deep };
		expect(ids(deep)).toEqual(["deep"]);
	});

	it("复杂的输入照常处理 (ii)", () => {
		const refs = Array.from({ length: 20_000 }, (_, i) => `\${{ nodes.n${i}.outputs.k }}`);
		const text = refs.join("");
		expect(text.length).toBeLessThan(INPUT_TEMPLATE_MAX_CHARS);
		expect(referencedNodeIds({ v: text }).size).toBe(20_000);

		const odd = { a: undefined, b: () => 1, c: Symbol("s"), d: 10n };
		expect(ids({ ...odd, e: "${{ nodes.e.outputs.k }}" })).toEqual(["e"]);
		const holey: unknown[] = new Array(2);
		holey[1] = "${{ nodes.f.outputs.k }}";
		expect(ids({ v: holey })).toEqual(["f"]);
	});

	it("复杂的输入照常处理 (iii)", () => {
		const strings = Array.from({ length: 50 }, (_, i) => `a \${{ nodes.n${i % 5}.outputs.k }} b`);
		scan.calls = 0;
		referencedNodeIds({ v: strings });
		expect(scan.calls).toBe(strings.length);
	});

	it("输入按预期处理 (i)", () => {
		const inputs = { v: [embedded("a"), embedded("b")] };
		const exact = 1 + 2 * embedded("a").length;
		const fits = check(inputs, exact);
		expect(fits).toMatchObject({ listed: ["a", "b"], asked: ["a", "b"], scanned: 2 });
		expect(fits.error).toBeUndefined();
		const over = check(inputs, exact - 1);
		expect(over).toMatchObject({ listed: ["a"], asked: ["a"], scanned: 1 });
		expect(over.error).toBeInstanceOf(InputsTooLargeError);
	});

	it("输入按预期处理 (ii)", () => {
		const long = `${"y".repeat(80)}${ref("b")}`;
		const result = check({ v: [embedded("a"), long, embedded("c")] }, 60);
		expect(result).toMatchObject({ listed: ["a"], asked: ["a"], scanned: 1 });
		expect(result.error).toBeInstanceOf(InputsTooLargeError);
	});

	it("输入按预期处理 (iii)", () => {
		const inputs = { v: [embedded("a"), embedded("b"), embedded("c"), embedded("d")] };
		const three = 1 + 3 * embedded("a").length;
		const result = check(inputs, three);
		expect(result).toMatchObject({ listed: ["a", "b", "c"], asked: ["a", "b", "c"], scanned: 3 });
		expect(result.error).toBeInstanceOf(InputsTooLargeError);
		const all = check(inputs, three + embedded("d").length);
		expect(all).toMatchObject({ listed: ["a", "b", "c", "d"], scanned: 4 });
		expect(all.error).toBeUndefined();
	});

	it("输入按预期处理 (iv)", () => {
		const inputs = { first: embedded("a"), second: embedded("b") };
		const keys = "first".length + "second".length;
		const noRoom = check(inputs, keys - 1);
		expect(noRoom).toMatchObject({ listed: [], asked: [], scanned: 0 });
		expect(noRoom.error).toBeInstanceOf(InputsTooLargeError);
		const one = check(inputs, keys + embedded("a").length);
		expect(one).toMatchObject({ listed: ["a"], asked: ["a"], scanned: 1 });
		const both = check(inputs, keys + 2 * embedded("a").length);
		expect(both).toMatchObject({ listed: ["a", "b"], scanned: 2 });
		expect(both.error).toBeUndefined();
	});

	it("输入按预期处理 (v)", () => {
		const known = new Set(["a"]);
		const long = `${"y".repeat(100)}${ref("a")}`;
		const result = check({ v: [embedded("ghost"), long] }, 60, known);
		expect(result).toMatchObject({ listed: ["ghost"], asked: ["ghost"], scanned: 1 });
		expect(result.error).not.toBeInstanceOf(InputsTooLargeError);
		expect(result.error?.message).toContain("nodes.ghost is not an earlier node");
	});

	it("输入按预期处理 (vi)", () => {
		const nested = {
			v: { p: embedded("a"), q: [embedded("b"), [embedded("c")]] },
			w: embedded("d"),
		};
		const order = ["a", "b", "c", "d"];
		for (let limit = 0; limit <= 130; limit++) {
			const result = check(nested, limit);
			expect(result.listed, String(limit)).toEqual(result.asked);
			expect(result.listed, String(limit)).toEqual(order.slice(0, result.listed.length).sort());
		}
	});

	it("输入按预期处理 (vii)", () => {
		const limits = [2, 6, 13, 30];
		let index = 0;
		for (const text of everyShortInput(4, FRAGMENTS)) {
			for (const input of shapes(text)) check(input, limits[index++ % limits.length] as number);
		}
		expect(index).toBeGreaterThan(20_000);
	}, 60_000);
});
