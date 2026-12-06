import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkFile, RULES } from "./support/reference-scan-check.js";

const real = readFileSync(new URL("../src/reference-scan.ts", import.meta.url), "utf8");

type Edit = (base: string) => string;
interface Fixture {
	id: string;
	/** 必须命中的规则（至少这些）。 */
	rules: string[];
	code: Edit | string;
}

/** 把锚点文字替换成另一段；锚点不存在就抛错。 */
function sub(base: string, from: string, to: string): string {
	const at = base.indexOf(from);
	if (at < 0) throw new Error(`锚点不在：${from}`);
	return base.slice(0, at) + to + base.slice(at + from.length);
}

/** 取一个顶层函数的完整文字。 */
function fnText(base: string, name: string): string {
	const start = base.indexOf(`function ${name}(`);
	if (start < 0) throw new Error(`函数不在：${name}`);
	const end = base.indexOf("\n}\n", start);
	if (end < 0) throw new Error(`函数没有结尾：${name}`);
	return base.slice(start, end + 3);
}

const ENTRY_A = "\tconst n = text.length;\n\tlet from = 0;";
const ENTRY_B = "\tconst n = text.length;\n\tif (n < 5";
const PUSH = "matches.push({ from: p, to: close + 2, path: cut(text, q, r, w) });";

/** 在 scanWithWork 开头的两个声明之间插入语句。 */
const inA =
	(extra: string): Edit =>
	(b) =>
		sub(b, ENTRY_A, `\tconst n = text.length;\n\t${extra}\n\tlet from = 0;`);

const NEG: Fixture[] = [
	{
		id: "N01",
		rules: ["B1", "B2", "W1"],
		code: inA('text.split("").forEach((c) => { void c; });'),
	},
	{ id: "N02", rules: ["B2", "W1"], code: inA("void text.matchAll(pattern);") },
	{ id: "N03", rules: ["B3", "B4", "W1"], code: inA("void /x/g.exec(text);") },
	{
		id: "N04",
		rules: ["W1", "W3"],
		code: (b) =>
			`${inA("void helper(text);")(b)}\nfunction helper(s: string): number { let k = 0; for (let i = 0; i < s.length; i++) k += s.charCodeAt(i); return k; }\n`,
	},
	{
		id: "N05",
		rules: ["W1"],
		code: inA("const t = text;\n\tfor (let i = 0; i < t.length; i++) void t.charCodeAt(i);"),
	},
	{ id: "N06", rules: ["W1"], code: inA("void text.charCodeAt(0);") },
	{
		id: "N07",
		rules: ["W1"],
		code: inA('const f = (): number => text.indexOf("x");\n\tvoid f;'),
	},
	{
		id: "N08",
		rules: ["W1"],
		code: (b) => sub(b, '!hasAt(text, "${{", 0, w)', '!text.startsWith("${{")'),
	},
	{
		id: "N09",
		rules: ["W1"],
		code: (b) =>
			sub(b, ENTRY_B, "\tconst n = text.length;\n\tvoid text.slice(n - 2);\n\tif (n < 5"),
	},
	{
		id: "N10",
		rules: ["W2"],
		code: (b) =>
			sub(
				b,
				"const code = text.charCodeAt(i);\n\t\tif (code === 10",
				"const code = text.slice(i, i + 1).length + text.charCodeAt(i) - 1;\n\t\tif (code === 10",
			),
	},
	{
		id: "N11",
		rules: ["W2"],
		code: (b) =>
			sub(
				b,
				"function nextTerminator(text: string, from: number, to: number, w: Work): number {\n\tw.ltCalls++;",
				'function nextTerminator(text: string, from: number, to: number, w: Work): number {\n\tvoid hasAt(text, "x", 0, w);\n\tw.ltCalls++;',
			),
	},
	{
		id: "N12",
		rules: ["W3"],
		code: (b) => `${b}\nfunction extra(s: string): number { return 0; }\n`,
	},
	{
		id: "N13",
		rules: ["W3"],
		code: (b) => `${b}\nfunction extra2(s): number { return 0; }\n`,
	},
	{
		id: "N14",
		rules: ["W5"],
		code: (b) =>
			sub(
				b,
				PUSH,
				"const sub = cut(text, q, r, w);\n\t\tmatches.push({ from: p, to: close + 2, path: sub });",
			),
	},
	{ id: "N15", rules: ["B1"], code: inA("matches.forEach(() => undefined);") },
	{ id: "N16", rules: ["B2"], code: inA('void "abc".split("");') },
	{ id: "N17", rules: ["B3"], code: inA("void ({ test: () => 1 }).test();") },
	{ id: "N18", rules: ["B4"], code: (b) => `${b}\nconst unused = /x/;\n` },
	{ id: "N19", rules: ["B5"], code: inA("for (const m of matches) void m;") },
	{ id: "N20", rules: ["B5"], code: inA("void [...matches];") },
	{ id: "N21", rules: ["B5"], code: inA("void Array.from(matches);") },
	{ id: "N22", rules: ["X1", "R1"], code: (b) => sub(b, fnText(b, "hasAt"), "") },
	{ id: "N23", rules: ["B1"], code: inA('void matches["forEach"];') },
	{ id: "N24", rules: ["W1"], code: inA("const [first] = text;\n\tvoid first;") },
	{ id: "N25", rules: ["W1"], code: inA("void `${text}`;") },
	{
		id: "N26",
		rules: ["H1", "R1"],
		code: inA(
			"const indexFrom = function (): number { const s = arguments[0] as string; let k = 0; for (let i = 0; i < s.length; i++) k += s.charCodeAt(i); return k; };",
		),
	},
	{
		id: "N27",
		rules: ["X1", "H1"],
		code: (b) =>
			sub(
				b,
				fnText(b, "indexFrom"),
				"function indexFrom(): number { const s = arguments[0] as string; let k = 0; for (let i = 0; i < s.length; i++) k += s.charCodeAt(i); return k; }\n",
			),
	},
	{
		id: "N28",
		rules: ["W5", "A1"],
		code: (b) =>
			sub(
				b,
				PUSH,
				'const holder = { path: cut(text, q, r, w) };\n\t\tvoid indexFrom(holder.path, "}}", 0, w, true);\n\t\tmatches.push({ from: p, to: close + 2, path: holder.path });',
			),
	},
	{
		id: "N29",
		rules: ["W5", "A1"],
		code: (b) =>
			sub(
				b,
				PUSH,
				'const sub = cut(text, q, r, w);\n\t\tvoid indexFrom(sub, "}}", 0, w, true);\n\t\tmatches.push({ from: p, to: close + 2, path: sub });',
			),
	},
	{ id: "N30", rules: ["H1"], code: (b) => `${b}\ntype hasAt = number;\n` },
	{ id: "N31", rules: ["H1"], code: inA("void arguments;") },
	{ id: "N32", rules: ["R1"], code: inA("const f = hasAt;\n\tvoid f;") },
	{ id: "N33", rules: ["A1"], code: inA('void hasAt("x", "y", 0, w);') },
	{ id: "N34", rules: ["K1"], code: inA('const tok = "x";\n\tvoid hasAt(text, tok, 0, w);') },
	{
		id: "N35",
		rules: ["X1"],
		code: (b) =>
			sub(
				b,
				fnText(b, "hasAt"),
				"function hasAt(text: string, token: string, at: number): boolean {\n\treturn text.startsWith(token, at);\n}\n",
			),
	},
	{
		id: "N36",
		rules: ["X1"],
		code: (b) =>
			sub(
				b,
				"function cut(text: string, from: number, to: number, w: Work): string {\n\tw.pathChars += to - from;\n\treturn text.slice(from, to);",
				"function cut(s: string, from: number, to: number, w: Work): string {\n\tw.pathChars += to - from;\n\treturn s.slice(from, to);",
			),
	},
	{
		id: "N37",
		rules: ["X1"],
		code: (b) =>
			sub(b, "return scanWithWork(text).matches;", "return scanWithWork(text).matches.slice();"),
	},
	{
		id: "N38",
		rules: ["H1"],
		code: (b) =>
			`${b}\nfunction indexFrom(text: string, token: string, from: number, w: Work, close: boolean): number;\n`,
	},
	{
		id: "N39",
		rules: ["X1", "W1", "A1"],
		code: (b) =>
			sub(
				b,
				"return wholeWithWork(text).value;",
				"const t = text;\n\treturn wholeWithWork(t).value;",
			),
	},
	{ id: "N40", rules: ["R1"], code: (b) => `${b}\nvoid hasAt("x", "y", 0, newWork());\n` },
];

const POS: Fixture[] = [
	{ id: "P1", rules: [], code: (b) => b },
	{ id: "P2", rules: [], code: inA("const m2 = text.length;\n\tvoid m2;") },
	{
		id: "P3",
		rules: [],
		code: (b) => `${b}\nfunction twice(a: number): number { return a * 2; }\n`,
	},
];

const build = (f: Fixture): string => (typeof f.code === "string" ? f.code : f.code(real));
const check = (code: string, disabled?: ReadonlySet<string>) => checkFile("v.ts", code, disabled);

/** 关掉一组规则后仍然报红的负例编号。 */
function redSet(disabled: ReadonlySet<string>): Set<string> {
	return new Set(NEG.filter((f) => check(build(f), disabled).length > 0).map((f) => f.id));
}

/** 单独关掉任一规则后都必须仍然报红的负例。 */
const KEY_IDS = ["N01", "N02", "N03", "N04", "N26", "N27", "N28", "N29"];

describe("引用扫描的结构检查", { timeout: 60_000 }, () => {
	it("真实文件没有违规", () => {
		expect(check(real)).toEqual([]);
	});

	it.each(NEG)("$id", (f) => {
		const got = new Set(check(build(f)).map((v) => v.rule));
		expect(got.size).toBeGreaterThan(0);
		for (const r of f.rules) expect(got).toContain(r);
	});

	it.each(POS)("$id", (f) => {
		expect(check(build(f))).toEqual([]);
	});

	it.each(RULES)("GM-%s", (r) => {
		const after = redSet(new Set([r]));
		const lost = NEG.map((f) => f.id).filter((id) => !after.has(id));
		expect(lost.length).toBeGreaterThan(0);
		for (const id of KEY_IDS) expect(after).toContain(id);
	});

	it("GM-ALL", () => {
		expect([...redSet(new Set(RULES))]).toEqual([]);
	});

	it.each([
		{
			id: "SM1",
			edit: (b: string) =>
				sub(
					b,
					"const q = skipSpace(text, 3, n - 2, w);",
					"const q = 3 + text.slice(3, n - 2).length - text.slice(3, n - 2).trimStart().length;",
				),
		},
		{
			id: "SM2",
			edit: (b: string) =>
				sub(
					b,
					"if (nextTerminator(text, q, r, w) !== -1) return",
					'if (text.split("\\n").length > 1) return',
				),
		},
		{
			id: "SM3",
			edit: (b: string) =>
				sub(
					b,
					'const p = indexFrom(text, "${{", from, w, false);',
					'const p = text.includes("${{") ? indexFrom(text, "${{", from, w, false) : -1;',
				),
		},
	])("$id", ({ edit }) => {
		expect(check(edit(real)).length).toBeGreaterThan(0);
	});
});
