import { describe, expect, it, vi } from "vitest";
import {
	INPUT_TEMPLATE_MAX_CHARS,
	InvalidReferenceError,
	ResolveBudget,
	type ResolveScope,
	referencedNodeIds,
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

const ids = (inputs: unknown): string[] => [...referencedNodeIds(inputs)].sort();

/** 记录解析时向前面节点的输出要过哪些节点；参数一律存在，缺失的输出按空处理。 */
class Asked extends Map<string, Record<string, unknown>> {
	readonly ids = new Set<string>();
	override get(id: string): Record<string, unknown> {
		this.ids.add(id);
		return {};
	}
}

function resolveAsked(inputs: Record<string, unknown>): { ids: Set<string>; failed: boolean } {
	const earlierOutputs = new Asked();
	const params = new Proxy(
		{},
		{
			getOwnPropertyDescriptor: () => ({ value: "p", enumerable: true, configurable: true }),
			get: () => "p",
		},
	);
	const scope: ResolveScope = { params, earlierOutputs, missingAsNull: true, runState: {} };
	let failed = false;
	try {
		resolveInputs(inputs, scope, new ResolveBudget(1 << 26));
	} catch (error) {
		if (!(error instanceof InvalidReferenceError)) throw error;
		failed = true;
	}
	return { ids: earlierOutputs.ids, failed };
}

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
				if (!asked.failed) {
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

	it("每个字符串只扫描一次", () => {
		const strings = Array.from({ length: 50 }, (_, i) => `a \${{ nodes.n${i % 5}.outputs.k }} b`);
		scan.calls = 0;
		referencedNodeIds({ v: strings });
		expect(scan.calls).toBe(strings.length);
	});
});
