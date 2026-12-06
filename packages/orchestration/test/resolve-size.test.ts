import { describe, expect, it, vi } from "vitest";
import {
	INPUT_TEMPLATE_MAX_CHARS,
	InputsTooLargeError,
	InvalidReferenceError,
	ResolveBudget,
	type ResolveScope,
	resolveInputs,
} from "../src/index.js";

// 派发前解析节点输入：解析出来的输入按写成 JSON 的字节数记账，超过上限就停。

const LIMIT = 4 * 1024 * 1024;
const HIGH = "\ud800";
const LOW = "\udc00";

const scopeOf = (params: Record<string, unknown>): ResolveScope => ({
	params,
	earlierOutputs: new Map(),
});
const realBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/** 自己数出来的连接处：相邻两个片段，左边以高代理项结尾、右边以低代理项开头。 */
function seamsOf(fragments: readonly string[]): number {
	const parts = fragments.filter((p) => p.length > 0);
	let seams = 0;
	for (let i = 1; i < parts.length; i++) {
		const left = (parts[i - 1] as string).charCodeAt((parts[i - 1] as string).length - 1);
		const right = (parts[i] as string).charCodeAt(0);
		if (left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff) seams++;
	}
	return seams;
}

const REF = "${{params.a}}";

/** 最紧的排布：开头一个高代理项，n 个引用，引用之间夹字面量，结尾一个低代理项；模板共 15n 个字符。 */
function dense(n: number): { template: string; fragments: string[] } {
	const value = LOW + HIGH;
	const fragments: string[] = [HIGH];
	let template = HIGH;
	for (let i = 0; i < n; i++) {
		template += REF;
		fragments.push(value);
		if (i < n - 1) {
			template += value;
			fragments.push(value);
		}
	}
	template += LOW;
	fragments.push(LOW);
	return { template, fragments };
}

function resolveWith(
	inputs: Record<string, unknown>,
	params: Record<string, unknown>,
	limit = LIMIT,
	budget = new ResolveBudget(limit),
) {
	return { result: resolveInputs(inputs, scopeOf(params), budget), budget };
}

describe("没有连接处合成字符时，记账的字节数就是解析结果写成 JSON 的字节数", () => {
	const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
		["普通输入", { a: "x", b: 1, c: true, d: null, e: [1, "two", { three: 3 }] }, {}],
		["内嵌引用", { a: `前${REF}后` }, { a: "值" }],
		["多个内嵌引用", { a: `${REF}-${REF}` }, { a: 12.5 }],
		["整值引用保持类型", { a: REF }, { a: { x: [1, 2, { y: "z" }] } }],
		["混合嵌套", { a: [{ b: [REF, `p${REF}`] }], c: { d: `${REF}` } }, { a: "你好😀" }],
		["空值引用", { a: `${REF}${REF}` }, { a: "" }],
		["需要转义的字符", { a: 'q"\\\n', b: `${REF}"` }, { a: "\t\u0000" }],
		["空容器", { a: [], b: {} }, {}],
	];
	it.each(cases)("%s", (_name, inputs, params) => {
		const { result, budget } = resolveWith(inputs, params);
		expect(budget.used).toBe(realBytes(result));
		expect(budget.exhausted).toBe(false);
	});
});

describe("上限的边界：恰好等于上限通过，多 1 字节就停", () => {
	it.each([
		["内嵌引用", { v: "p${{params.pad}}" }],
		["整值引用", { v: "${{params.pad}}" }],
		["混合嵌套", { v: [{ w: "${{params.pad}}" }, "q${{params.pad}}"] }],
	])("%s", (_name, inputs) => {
		const base = realBytes(resolveWith(inputs, { pad: "" }).result);
		const limit = 5000;
		const room = limit - base;
		const copies = JSON.stringify(inputs).split("${{params.pad}}").length - 1;
		const each = Math.floor(room / copies);
		const params = { pad: "x".repeat(each) };
		const exact = realBytes(resolveWith(inputs, params, 1 << 30).result);
		const passes = resolveWith(inputs, params, exact);
		expect(passes.budget.used).toBe(exact);
		const budget = new ResolveBudget(exact - 1);
		expect(() => resolveInputs(inputs, scopeOf(params), budget)).toThrow(InputsTooLargeError);
		expect(budget.used).toBe(budget.limit);
		expect(budget.exhausted).toBe(true);
	});
});

describe("失败之后：记满、之后的解析立即停", () => {
	it("used 记满到 limit，不超过", () => {
		const budget = new ResolveBudget(100);
		expect(() => resolveInputs({ a: "x".repeat(200) }, scopeOf({}), budget)).toThrow(
			InputsTooLargeError,
		);
		expect(budget.used).toBe(100);
		expect(budget.exhausted).toBe(true);
	});

	it("同一份预算再解析：什么都不读、立即抛", () => {
		const budget = new ResolveBudget(100);
		expect(() => resolveInputs({ a: "x".repeat(200) }, scopeOf({}), budget)).toThrow();
		const visited = budget.visited;
		const measured = budget.measured;
		expect(() => resolveInputs({ b: 1 }, scopeOf({}), budget)).toThrow(InputsTooLargeError);
		expect(budget.visited).toBe(visited);
		expect(budget.measured).toBe(measured);
		expect(budget.used).toBe(100);
	});

	it("没超限时多次解析共用预算：累加", () => {
		const budget = new ResolveBudget(1000);
		resolveInputs({ a: "x" }, scopeOf({}), budget);
		const first = budget.used;
		resolveInputs({ a: "x" }, scopeOf({}), budget);
		expect(budget.used).toBe(first * 2);
	});

	it("引用无效是另一类错误：不记满", () => {
		const budget = new ResolveBudget(1000);
		expect(() => resolveInputs({ a: "${{params.nope}}" }, scopeOf({}), budget)).toThrow(
			InvalidReferenceError,
		);
		expect(budget.exhausted).toBe(false);
	});
});

describe("每个内嵌引用的字符串只记一次账", () => {
	it("charge 对这个字符串只调一次", () => {
		const budget = new ResolveBudget(LIMIT);
		const charge = vi.spyOn(budget, "charge");
		resolveInputs({ a: `x${REF}y${REF}z` }, scopeOf({ a: "v" }), budget);
		// 对象一次、字符串一次。
		expect(charge).toHaveBeenCalledTimes(2);
		expect(budget.used).toBe(realBytes({ a: "xvyvz" }));
	});

	it("整值引用、普通字符串、标量各记一次", () => {
		const budget = new ResolveBudget(LIMIT);
		const charge = vi.spyOn(budget, "charge");
		resolveInputs({ a: REF, b: "s", c: 3 }, scopeOf({ a: [1] }), budget);
		expect(charge).toHaveBeenCalledTimes(4);
	});
});

describe("相邻片段合成一个字符的连接处：每个连接处多算 8 字节，多算的上界", () => {
	const countFor = (n: number) => {
		const { template, fragments } = dense(n);
		const budget = new ResolveBudget(1 << 28);
		const result = resolveInputs({ k: template }, scopeOf({ a: LOW + HIGH }), budget);
		return { template, fragments, budget, result };
	};

	it.each([1, 2, 1000])("n = %i：多算恰为 8 × 连接处数、连接处数 2n", (n) => {
		const { fragments, budget, result } = countFor(n);
		const seams = seamsOf(fragments);
		expect(seams).toBe(2 * n);
		expect(budget.used - realBytes(result)).toBe(8 * seams);
		expect(budget.used - realBytes(result)).toBe(16 * n);
	});

	it("最紧的样本：放在文字总长的上限里，多算等于上界", () => {
		const n = Math.floor((INPUT_TEMPLATE_MAX_CHARS - 1) / 15);
		expect(n).toBe(69_905);
		const { template, fragments, budget, result } = countFor(n);
		expect(1 + template.length).toBe(INPUT_TEMPLATE_MAX_CHARS);
		const seams = seamsOf(fragments);
		expect(seams).toBe(139_810);
		const extra = budget.used - realBytes(result);
		expect(extra).toBe(1_118_480);
		expect(extra).toBe(8 * Math.floor((2 * (1 + template.length)) / 15));
		expect(extra).toBeGreaterThanOrEqual(16 * n);
		expect(realBytes(result)).toBeGreaterThanOrEqual(budget.used / 3);
	});

	it("空值引用隔开的字面量：连接处数不超过上界，且比最紧样本少得多", () => {
		const gap = "${{params.empty}}";
		const parts: string[] = [];
		let template = "";
		const repeat = 2000;
		for (let i = 0; i < repeat; i++) {
			template += HIGH + gap + LOW;
			parts.push(HIGH, LOW);
		}
		const budget = new ResolveBudget(1 << 28);
		const result = resolveInputs({ k: template }, scopeOf({ empty: "" }), budget);
		const seams = seamsOf(parts);
		expect(seams).toBe(repeat);
		expect(seams).toBeLessThanOrEqual(Math.floor((2 * template.length) / 15));
		expect(budget.used - realBytes(result)).toBe(8 * seams);
		expect(seams).toBeLessThan(Math.floor((2 * template.length) / 15));
	});

	it("随机：多算恰为 8 × 自己数的连接处数，且每个字符串的连接处数不超过上界", () => {
		let seed = 12345;
		const random = () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed / 0x7fffffff;
		};
		const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
		const pieces = ["", "a", HIGH, LOW, HIGH + LOW, LOW + HIGH, "😀", "中"];
		for (let round = 0; round < 300; round++) {
			const count = 1 + Math.floor(random() * 8);
			const fragments: string[] = [];
			let template = "";
			const params: Record<string, string> = {};
			for (let i = 0; i < count; i++) {
				const literal = pick(pieces);
				const value = pick(pieces);
				params[`p${i}`] = value;
				template += `${literal}\${{params.p${i}}}`;
				fragments.push(literal, value);
			}
			const tail = pick(pieces);
			template += tail;
			fragments.push(tail);
			const budget = new ResolveBudget(1 << 20);
			const result = resolveInputs({ k: template }, scopeOf(params), budget);
			const seams = seamsOf(fragments);
			expect(budget.used - realBytes(result)).toBe(8 * seams);
			expect(seams).toBeLessThanOrEqual(Math.floor((2 * template.length) / 15));
		}
	});
});

describe("连接处多算时边界上：边界上的两侧", () => {
	const MAX_SEAM_REFS = Math.floor((INPUT_TEMPLATE_MAX_CHARS - 17) / 15);

	function inputsFor(n: number) {
		return { k: dense(n).template, p: "${{params.pad}}" };
	}

	it("可构造的最大连接处数下：真实字节 B − 8s 通过，多 1 字节被拒，窗口宽度恰为 8s", () => {
		const n = MAX_SEAM_REFS;
		expect(n).toBe(69_903);
		const s = 2 * n;
		const inputs = inputsFor(n);
		const scopeFor = (pad: number) => scopeOf({ a: LOW + HIGH, pad: "x".repeat(pad) });
		const base = realBytes(resolveInputs(inputs, scopeFor(0), new ResolveBudget(1 << 30)));
		const pad = LIMIT - 8 * s - base;
		const pass = new ResolveBudget(LIMIT);
		const passed = resolveInputs(inputs, scopeFor(pad), pass);
		expect(realBytes(passed)).toBe(LIMIT - 8 * s);
		expect(pass.used).toBe(LIMIT);
		expect(pass.exhausted).toBe(false);

		const reject = new ResolveBudget(LIMIT);
		const scope = scopeFor(pad + 1);
		expect(() => resolveInputs(inputs, scope, reject)).toThrow(InputsTooLargeError);
		expect(reject.used).toBe(LIMIT);
		expect(realBytes(resolveInputs(inputs, scope, new ResolveBudget(1 << 30)))).toBe(
			LIMIT - 8 * s + 1,
		);
		expect(8 * s).toBeLessThanOrEqual(1_118_480);
	});
});

describe("没有连接处合成字符时的边界", () => {
	it("真实字节恰为上限通过，多 1 字节被拒，被拒时 used 记满", () => {
		const lengthFor = (n: number) => ({ a: "x".repeat(n) });
		const inputs = { k: `a${REF}` };
		const overhead = realBytes(
			resolveInputs(inputs, scopeOf({ a: "" }), new ResolveBudget(1 << 20)),
		);
		const limit = 10_000;
		const params = lengthFor(limit - overhead);
		const pass = new ResolveBudget(limit);
		const result = resolveInputs(inputs, scopeOf(params), pass);
		expect(realBytes(result)).toBe(limit);
		expect(pass.used).toBe(limit);
		const reject = new ResolveBudget(limit);
		expect(() => resolveInputs(inputs, scopeOf(lengthFor(limit - overhead + 1)), reject)).toThrow(
			InputsTooLargeError,
		);
		expect(reject.used).toBe(limit);
	});
});

describe("输入表达式的文字总长上限", () => {
	it("恰好等于上限通过，多 1 个字符被拒", () => {
		const n = Math.floor((INPUT_TEMPLATE_MAX_CHARS - 1) / 15);
		const pass = new ResolveBudget(1 << 28);
		resolveInputs({ k: dense(n).template }, scopeOf({ a: "" }), pass);
		expect(pass.templateChars).toBe(INPUT_TEMPLATE_MAX_CHARS);

		const budget = new ResolveBudget(1 << 28);
		const longer = `${dense(n).template}x`;
		let thrown: unknown;
		try {
			resolveInputs({ k: longer }, scopeOf({ a: "" }), budget);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(InputsTooLargeError);
		expect((thrown as InputsTooLargeError).reason).toBe("template");
		expect(budget.templateChars).toBeLessThanOrEqual(INPUT_TEMPLATE_MAX_CHARS);
	});

	it("键也算，分在多个输入里的文字合起来算", () => {
		const budget = new ResolveBudget(1 << 28, { templateLimit: 10 });
		expect(() => resolveInputs({ ab: "cdef", gh: "ijk" }, scopeOf({}), budget)).toThrow(
			InputsTooLargeError,
		);
		const ok = new ResolveBudget(1 << 28, { templateLimit: 10 });
		resolveInputs({ ab: "cdef", g: "ijk" }, scopeOf({}), ok);
		expect(ok.templateChars).toBe(10);
	});

	it("每次解析重新计数", () => {
		const budget = new ResolveBudget(1 << 28, { templateLimit: 10 });
		resolveInputs({ ab: "cdef" }, scopeOf({}), budget);
		resolveInputs({ ab: "cdef" }, scopeOf({}), budget);
		expect(budget.templateChars).toBe(6);
	});
});

describe("超限的错误：只带大小，不带值", () => {
	it("列出已处理完的最大的几个顶层输入", () => {
		const budget = new ResolveBudget(2000);
		let thrown: unknown;
		try {
			resolveInputs(
				{
					small: "a",
					big: "b".repeat(500),
					mid: "c".repeat(100),
					bigger: "d".repeat(600),
					tiny: 1,
					last: "e".repeat(5000),
					after: "f",
				},
				scopeOf({}),
				budget,
			);
		} catch (error) {
			thrown = error;
		}
		const error = thrown as InputsTooLargeError;
		expect(error).toBeInstanceOf(InputsTooLargeError);
		expect(error.reason).toBe("resolved");
		expect(error.limit).toBe(2000);
		expect(error.inputs.map((i) => i.name)).toEqual(["bigger", "big", "mid", "last"]);
		expect(error.inputs.at(-1)?.exact).toBe(false);
		expect(error.more).toBe(true);
		expect(JSON.stringify(error.inputs)).not.toContain("dddd");
	});
});

describe("分配之前先记账、再调用探针", () => {
	it("内嵌引用的字符串：探针的参数是码元数，调用时已记账", () => {
		const seen: Array<{ size: number; used: number }> = [];
		const budget = new ResolveBudget(LIMIT);
		budget.onAllocate = (size) => seen.push({ size, used: budget.used });
		resolveInputs({ k: `ab${REF}cd` }, scopeOf({ a: "XYZ" }), budget);
		expect(seen.map((s) => s.size)).toEqual([1, 7]);
		// 对象的框架记账之后调探针；字符串记账之后调探针。
		expect(seen[1]?.used).toBe(budget.used);
	});

	it("容器：探针的参数是元素个数或键的个数", () => {
		const sizes: number[] = [];
		const budget = new ResolveBudget(LIMIT, { onAllocate: (size) => sizes.push(size) });
		resolveInputs({ a: [1, 2, 3], b: { c: 1, d: 2 } }, scopeOf({}), budget);
		expect(sizes).toEqual([2, 3, 2]);
	});

	it("探针的累计不超过记账的字节数", () => {
		let total = 0;
		const budget = new ResolveBudget(LIMIT, { onAllocate: (size) => (total += size) });
		resolveInputs({ a: [1, 2, 3], b: `x${REF}` }, scopeOf({ a: "yy" }), budget);
		expect(total).toBeLessThanOrEqual(budget.used);
	});
});

describe("引用的写法和正则一致", () => {
	/** 参照：原来用正则替换的做法。 */
	const REFERENCE = /\$\{\{\s*(.*?)\s*\}\}/g;
	const reference = (text: string): string | "invalid" => {
		let invalid = false;
		const out = text.replace(REFERENCE, (_m, path: string) => {
			if (path !== "params.a") {
				invalid = true;
				return "";
			}
			return "V";
		});
		return invalid ? "invalid" : out;
	};

	it("随机的短字符串：结果和正则替换一致", () => {
		let seed = 777;
		const random = () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed / 0x7fffffff;
		};
		const atoms = [
			"${{",
			"}}",
			" ",
			"\n",
			"\r",
			" ",
			" ",
			"　",
			"a",
			"params.a",
			"{",
			"$",
			"}",
			"x y",
			"\t",
		];
		for (let round = 0; round < 3000; round++) {
			const length = 1 + Math.floor(random() * 10);
			let text = "";
			for (let i = 0; i < length; i++) text += atoms[Math.floor(random() * atoms.length)];
			const expected = reference(text);
			let actual: string;
			try {
				actual = String(
					resolveInputs({ k: text }, scopeOf({ a: "V" }), new ResolveBudget(LIMIT)).k,
				);
			} catch (error) {
				if (!(error instanceof InvalidReferenceError)) throw error;
				actual = "invalid";
			}
			expect(actual, JSON.stringify(text)).toBe(expected);
		}
	});
});
