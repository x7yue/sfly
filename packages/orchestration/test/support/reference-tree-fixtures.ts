// 源码树检查的夹具表：编号、规则编号、代码。
import type { Rule } from "./reference-tree-check.js";

export interface Fixture {
	id: string;
	/** 必须命中的规则编号。 */
	rules: readonly Rule[];
	code: string;
}
export interface CodeOnly {
	id: string;
	code: string;
}

const PRELUDE = "declare const s: string; declare const p: string; ";
const BT = String.fromCharCode(96);
const DS = String.fromCharCode(36);

/** 转义写法的夹具。 */
export const ESCAPED_RED: readonly Fixture[] = [
	{ id: "B1", rules: ["L"], code: String.raw`const r = /\x24\x7b\x7b(.*?)\x7d\x7d/g;` },
	{
		id: "B2",
		rules: ["C"],
		code: String.raw`const r = new RegExp("\\x24\\x7b\\x7b(.*?)\\x7d\\x7d", "g");`,
	},
	{
		id: "B3",
		rules: ["L"],
		code: String.raw`const r = /\u0024\u007b\u007b\s*(.*?)\s*\u007d\u007d/g;`,
	},
	{ id: "B4", rules: ["L"], code: String.raw`const r = /\u{24}\u{7b}\u{7b}(.*?)\u{7d}\u{7d}/gu;` },
	{ id: "N-a", rules: ["L"], code: String.raw`const r = /\$\{\{\s*(.*?)\s*\}\}/g;` },
	{ id: "N-b", rules: ["L"], code: String.raw`const r = /\$\{{(.*?)}}/g;` },
];
/** 变异 BM1 用的编号。 */
export const BEHAVIOR_IDS: readonly string[] = ["B1", "B2", "B3", "B4"];
/** 变异 BM1 用的编号。 */
export const NORMALIZED_IDS: readonly string[] = ["N-a", "N-b"];

/** 动态构造的夹具。 */
export const DYNAMIC_RED: readonly Fixture[] = [
	{
		id: "V1",
		rules: ["C"],
		code: `const piece = getPart(); const r = new RegExp(String.raw${BT}\\x24${DS}{piece}\\x7b\\x7b(.*?)\\x7d\\x7d${BT}, "g");`,
	},
	{
		id: "V2",
		rules: ["C"],
		code: `const piece = getPart(); const r = new RegExp(${BT}${DS}${DS}{piece}{{(.*?)}}${BT}, "g");`,
	},
	{ id: "V3", rules: ["C"], code: 'const f = getFlags(); const r = new RegExp("a", f);' },
	{ id: "V4", rules: ["RV"], code: 'const make = RegExp; const r = make("x");' },
];

/** 普通写法的绿例。 */
export const ORDINARY_GREEN: readonly CodeOnly[] = [
	{ id: "O1", code: String.raw`const t = /\$(\{(?:\{\s*)?)?([\w.-]*)$/;` },
	{ id: "O2", code: String.raw`const a = /\{\{(.*?)\}\}/g;` },
	{ id: "O3", code: String.raw`const a = /\$\d+/g;` },
];

/** 红例：必须红且命中指定的规则。 */
export const RED_FIRST: readonly Fixture[] = [
	{
		id: "R01",
		rules: ["RG", "RT", "RA"],
		code: String.raw`const ctor = globalThis['RegExp']; const re = ctor('\x24\x7b\x7b(.*?)\x7d\x7d','g');`,
	},
	{
		id: "R02",
		rules: ["RR", "RG", "RT", "RA"],
		code: String.raw`const ctor = Reflect.get(globalThis,'RegExp'); const re = ctor('\x24\x7b\x7b(.*?)\x7d\x7d','g');`,
	},
	{ id: "R03", rules: ["RN", "RA"], code: 'const C = globalThis.RegExp; C("x");' },
	{ id: "R04", rules: ["RN"], code: 'const C = window.RegExp; C("x");' },
	{ id: "R05", rules: ["RN"], code: 'const C = global.RegExp; C("x");' },
	{ id: "R06", rules: ["RN"], code: 'const C = self.RegExp; C("x");' },
	{ id: "R07", rules: ["RV"], code: 'const make = RegExp; make("x");' },
	{ id: "R08", rules: ["RV"], code: "function use(c: unknown) { return c; } use(RegExp);" },
	{ id: "R09", rules: ["RV"], code: "const get = () => RegExp;" },
	{ id: "R10", rules: ["RA"], code: 'function mk(c: RegExpConstructor) { return c("x"); }' },
	{
		id: "R11",
		rules: ["RA"],
		code: 'interface Box { ctor: RegExpConstructor } function f(b: Box) { return b.ctor("x"); }',
	},
	{ id: "R12", rules: ["RG"], code: 'const { RegExp: R2 } = globalThis; R2("x");' },
	{ id: "R13", rules: ["RG"], code: 'const k = "Reg" + "Exp"; const C = globalThis[k]; C("x");' },
	{ id: "R14", rules: ["RN"], code: 'declare const host: any; host.RegExp("x");' },
	{
		id: "R15",
		rules: ["RW"],
		code: 'function f(RegExp: (s: string) => unknown) { return RegExp("x"); }',
	},
	{ id: "R16", rules: ["RW"], code: 'import { RegExp } from "./elsewhere"; RegExp("x");' },
	{
		id: "R17",
		rules: ["RV"],
		code: 'const r = new (RegExp as unknown as new (s: string) => object)("x");',
	},
	{ id: "R18", rules: ["RG"], code: "declare function g(x: unknown): void; g(globalThis);" },
	{ id: "R20", rules: ["RR"], code: "declare const o: object; Reflect.ownKeys(o);" },
	{ id: "R21", rules: ["RR"], code: 'eval("1+1");' },
	{ id: "R22", rules: ["RR"], code: 'const f = new Function("return 1");' },
	{ id: "R23", rules: ["RR"], code: 'const f = Function("return 1");' },
	{ id: "R24", rules: ["RK"], code: "declare const o: object; const c = o.constructor;" },
	{ id: "R25", rules: ["RK"], code: 'declare const o: any; const c = o["constructor"];' },
	{ id: "R26", rules: ["RK"], code: 'const c = /x/.constructor("y");' },
	{
		id: "R27",
		rules: ["RS"],
		code: "class A extends Array { static get [Symbol.species]() { return Array; } }",
	},
	{ id: "R28", rules: ["RP"], code: "declare const o: object; Object.getPrototypeOf(o);" },
	{ id: "R29", rules: ["RP"], code: "declare const o: any; const p = o.__proto__;" },
	{ id: "R30", rules: ["RP"], code: "const o = { __proto__: null };" },
	{ id: "R31", rules: ["RT"], code: 'const name = "RegExp";' },
	{ id: "R32", rules: ["RT"], code: "const name = `RegExp`;" },
	{ id: "R33", rules: ["RT"], code: 'const name = "constructor";' },
	{ id: "R34", rules: ["RP"], code: "declare const o: object; Object.setPrototypeOf(o, null);" },
	{
		id: "R40",
		rules: ["RM1"],
		code: String.raw`declare const s: string; s.match("\\x24\\x7b\\x7b(.*?)\\x7d\\x7d");`,
	},
	{
		id: "R41",
		rules: ["RM1"],
		code: String.raw`declare const s: string; s.matchAll("\\$\\{\\{(.*?)\\}\\}");`,
	},
	{ id: "R42", rules: ["RM2"], code: `${PRELUDE}s.match(p);` },
	{
		id: "R43",
		rules: ["RM2"],
		code: "declare const s: string; declare function getRe(): string; s.matchAll(getRe());",
	},
	{ id: "R44", rules: ["RM2"], code: `${PRELUDE}s.search(p);` },
	{ id: "R45", rules: ["RM2"], code: "declare const x: any; declare const p: string; x.match(p);" },
	{ id: "R46", rules: ["RM3"], code: `${PRELUDE}const m = s.match; m.call(s, p);` },
	{ id: "R47", rules: ["RM3"], code: `${PRELUDE}s.match.call(s, p);` },
	{
		id: "R48",
		rules: ["RE"],
		code: 'declare const s: string; declare const k: "match"; declare const p: string; s[k](p);',
	},
	{
		id: "R49",
		rules: ["RM2"],
		code: 'import { PATTERN } from "./elsewhere"; declare const s: string; s.matchAll(PATTERN);',
	},
	{
		id: "R50",
		rules: ["RX"],
		code: 'import { runInNewContext } from "node:vm"; runInNewContext("1");',
	},
	{
		id: "R51",
		rules: ["RX"],
		code: 'import { createRequire } from "node:module"; const r = createRequire(import.meta.url);',
	},
	{ id: "R52", rules: ["RX"], code: 'const m = require("./x");' },
	{ id: "R53", rules: ["RX"], code: "declare const name: string; const m = import(name);" },
	{
		id: "E01",
		rules: ["E"],
		code: String.raw`declare function keep(x: string): void; keep("\\$\\{\\{(.*?)\\}\\}");`,
	},
];

/** 红例。 */
export const RED_SECOND: readonly Fixture[] = [
	{ id: "R60", rules: ["RGN"], code: 'const f = globalThis.Function("return 1");' },
	{ id: "R61", rules: ["RGN"], code: 'globalThis.eval("1");' },
	{ id: "R62", rules: ["RGN"], code: 'const f = window.Function("return 1");' },
	{ id: "R63", rules: ["RGN"], code: 'self.eval("1");' },
	{ id: "R64", rules: ["RGN"], code: "const r = globalThis.Reflect;" },
	{ id: "R65", rules: ["RGN"], code: "const P = globalThis.Proxy;" },
	{ id: "R66", rules: ["RGN"], code: 'const f = global.Function("return 1");' },
	{ id: "R67", rules: ["RGN"], code: 'const f = globalThis.globalThis.Function("return 1");' },
	{
		id: "R68",
		rules: ["RG"],
		code: 'const d = Object.getOwnPropertyDescriptor(globalThis, "Function");',
	},
	{ id: "R69", rules: ["RG"], code: "const d = Object.getOwnPropertyDescriptors(globalThis);" },
	{ id: "R70", rules: ["RG"], code: "const e = Object.entries(globalThis);" },
	{ id: "R71", rules: ["RG"], code: "const v = Object.values(globalThis);" },
	{ id: "R72", rules: ["RG"], code: "const o = Object.assign({}, globalThis);" },
	{ id: "R73", rules: ["RGW", "RG"], code: 'with (globalThis) { fetch("x"); }' },
	{ id: "R74", rules: ["RGW"], code: "declare const o: { a: number }; with (o) { a; }" },
	{ id: "R75", rules: ["RG"], code: 'globalThis?.fetch("x");' },
	{ id: "R76", rules: ["RG"], code: 'globalThis["fetch"]("x");' },
	{ id: "R77", rules: ["RG"], code: 'const g = globalThis; g.Function("return 1");' },
	{ id: "R78", rules: ["RGN"], code: "const t = typeof globalThis.Function;" },
	{ id: "R79", rules: ["RGN"], code: 'const f = window.self.Function("return 1");' },
	{ id: "R80", rules: ["RM4"], code: "declare const s: string | undefined; s?.match(/a/);" },
	{ id: "R81", rules: ["RM4"], code: "declare const s: string; s.match?.(/a/);" },
	{ id: "R82", rules: ["RE"], code: `${PRELUDE} s["match"](/a/);` },
	{ id: "R83", rules: ["RE"], code: `${PRELUDE} s["ma" + "tch"](/a/);` },
	{ id: "R84", rules: ["RE"], code: "declare const s: string; s[`match`](/a/);" },
	{ id: "R85", rules: ["RE"], code: `${PRELUDE} const k = "match" + "All"; s[k](/a/g);` },
	{ id: "R86", rules: ["RE"], code: `${PRELUDE} declare const k: string; s[k](/a/);` },
	{ id: "R87", rules: ["RE"], code: "declare const x: any; declare const k: string; x[k](/a/);" },
	{ id: "R88", rules: ["RB"], code: `${PRELUDE} const { match } = s;` },
	{ id: "R89", rules: ["RB"], code: `${PRELUDE} const { match: m } = s;` },
	{ id: "R90", rules: ["RB"], code: `${PRELUDE} let m: unknown; ({ match: m } = s);` },
	{ id: "R91", rules: ["RB"], code: `${PRELUDE} const k = "sea" + "rch"; const { [k]: f } = s;` },
	{ id: "R92", rules: ["RB"], code: `${PRELUDE} declare const k: string; const { [k]: f } = s;` },
	{ id: "R93", rules: ["RM3"], code: `${PRELUDE} const f = s.match;` },
	{ id: "R94", rules: ["RM3"], code: `${PRELUDE} s.match.apply(s, [p]);` },
	{ id: "R95", rules: ["RM3"], code: `${PRELUDE} const f = s.replace.bind(s);` },
	{ id: "R96", rules: ["RM3"], code: `${PRELUDE} s.split.call(s, ",");` },
	{ id: "R97", rules: ["RMP", "RM3"], code: `${PRELUDE} String.prototype.match.call(s, p);` },
	{ id: "R98", rules: ["RMP"], code: `${PRELUDE} String.prototype.match(/a/);` },
	{ id: "R99", rules: ["RMP", "RE"], code: `${PRELUDE} const f = String["prototype"]["match"];` },
	{
		id: "R100",
		rules: ["RV", "RMP", "RM3"],
		code: 'declare const r: unknown; RegExp.prototype.exec.call(r, "x");',
	},
	{
		id: "R101",
		rules: ["RR", "RMP", "RM3"],
		code: `${PRELUDE} Reflect.apply(String.prototype.match, s, [p]);`,
	},
	{ id: "R102", rules: ["RR"], code: `${PRELUDE} const f = Reflect.get(s, "match");` },
	{ id: "R103", rules: ["RM3"], code: "const r = /a/g; const f = r.exec;" },
	{ id: "R104", rules: ["RM3"], code: 'const r = /a/g; ["a"].filter(r.test);' },
	{ id: "R105", rules: ["RM3"], code: "declare const o: { test: unknown }; o.test = 1;" },
	{ id: "R106", rules: ["RM4"], code: 'declare const s: string | undefined; s?.split(",");' },
	{ id: "R110", rules: ["RM5"], code: `${PRELUDE} s.replace(p, "x");` },
	{
		id: "R111",
		rules: ["RM5"],
		code: `${PRELUDE} declare function getP(): string; s.replaceAll(getP(), "");`,
	},
	{ id: "R112", rules: ["RM5"], code: `${PRELUDE} s.split(p);` },
	{
		id: "R113",
		rules: ["RM5"],
		code: 'import { SEP } from "./elsewhere"; declare const s: string; s.split(SEP);',
	},
	{
		id: "R114",
		rules: ["RM5"],
		code: 'declare const s: string; function f(r: RegExp) { return s.replace(r, "x"); }',
	},
	{
		id: "R115",
		rules: ["RM5"],
		code: "declare const x: any; declare const p: string; x.split(p);",
	},
	{ id: "R116", rules: ["RSY"], code: "const k = Symbol.replace;" },
	{ id: "R117", rules: ["RSY"], code: "const k = Symbol.match;" },
	{ id: "R118", rules: ["RSY"], code: "const k = Symbol.matchAll;" },
	{ id: "R119", rules: ["RSY"], code: "const k = Symbol.search;" },
	{ id: "R120", rules: ["RSY"], code: "const k = Symbol.split;" },
	{ id: "R121", rules: ["RSY"], code: 'const k = Symbol["split"];' },
	{ id: "R122", rules: ["RSY"], code: "const S = Symbol; const k = S.replace;" },
	{ id: "R123", rules: ["RSY"], code: "class P { [Symbol.replace](s: string) { return s; } }" },
	{ id: "R124", rules: ["RSY"], code: "const o = { [Symbol.split]: (s: string) => [s] };" },
	{ id: "R125", rules: ["RSY"], code: "declare const k: string; const x = Symbol[k as never];" },
	{ id: "R126", rules: ["RSY"], code: "declare function use(x: unknown): void; use(Symbol);" },
	{
		id: "R127",
		rules: ["RMS", "RM2"],
		code: "class Str extends String {} declare const p: string; declare const t: Str; t.match(p);",
	},
	{ id: "R128", rules: ["RMS"], code: 'const S2 = String; const t = new S2("a");' },
	{ id: "R129", rules: ["RMS"], code: '["a"].map(String);' },
	{
		id: "R130",
		rules: ["RE"],
		code: 'declare const x: any; const key = ["ma", "tch"].join(""); const f = x[key];',
	},
	{
		id: "R131",
		rules: ["RE"],
		code: 'declare const x: any; const f = x[String.fromCharCode(109, 97) + "tch"];',
	},
	{
		id: "R132",
		rules: ["RE"],
		code: 'declare const flag: boolean; declare const s: string; const k = flag ? "match" : "trim"; s[k](/a/);',
	},
	{
		id: "R133",
		rules: ["RM5"],
		code: 'declare const o: { replace(a: string, b: string): string }; declare const p: string; o.replace(p, "");',
	},
	{
		id: "R134",
		rules: ["RM2"],
		code: 'declare const p: string; ("abc" as unknown as { match(p: string): unknown }).match(p);',
	},
	{
		id: "R135",
		rules: ["RM1"],
		code: String.raw`declare const o: { match(p: string): unknown }; o.match("\\x24\\x7b\\x7b(.*?)\\x7d\\x7d");`,
	},
];

/** 红例。 */
export const RED_THIRD: readonly Fixture[] = [
	{
		id: "R136",
		rules: ["RE"],
		code: `${PRELUDE} declare const k: "match" | undefined; s[k || "trim"](/a/);`,
	},
	{
		id: "R137",
		rules: ["RE"],
		code: `${PRELUDE} declare const k: "match" | undefined; s[k ?? "trim"](/a/);`,
	},
	{ id: "R138", rules: ["RE"], code: `${PRELUDE} const k = "match"; s[k && "trim"](/a/);` },
	{
		id: "R140",
		rules: ["C"],
		code: "const String = { raw: (_s: TemplateStringsArray) => `x` }; const r = new RegExp(String.raw`abc`, `g`);",
	},
	{
		id: "R141",
		rules: ["C"],
		code: "function f(String: { raw(s: TemplateStringsArray): string }) { return new RegExp(String.raw`abc`); }",
	},
	{
		id: "R142",
		rules: ["C"],
		code: 'import { String } from "./other"; const r = new RegExp(String.raw`abc`);',
	},
	{ id: "R143", rules: ["C"], code: 'const r = new RegExp(String["raw"]`abc`);' },
	{ id: "R144", rules: ["C"], code: "const r = new RegExp((0, String.raw)`abc`);" },
];
/** 变异 BM8 用的编号。 */
export const RAW_SYMBOL_IDS: readonly string[] = ["R140", "R141", "R142"];
/** 变异 BM7 用的编号。 */
export const BRANCH_IDS: readonly string[] = ["R136", "R137", "R138"];

/** 绿例：必须不红。 */
export const GREEN: readonly CodeOnly[] = [
	{ id: "G01", code: "declare const s: string; s.match(/a+/);" },
	{ id: "G02", code: "const RE = /a+/g; declare const s: string; [...s.matchAll(RE)];" },
	{
		id: "G03",
		code: 'const RE = new RegExp("a+", "g"); declare const s: string; [...s.matchAll(RE)];',
	},
	{ id: "G04", code: 'declare const s: string; s.match("abc"); s.search("x+");' },
	{ id: "G05", code: 'const a = new RegExp("a+", "g"); a.test("x");' },
	{
		id: "G06",
		code: 'const w = typeof window !== "undefined"; declare const window: any; window.location; globalThis.fetch;',
	},
	{
		id: "G07",
		code: 'type K = "RegExp"; declare const x: RegExpExecArray | null; type T = RegExp; let n: K | undefined;',
	},
	{ id: "G08", code: "class X { constructor(readonly a: number) {} }" },
	{
		id: "G09",
		code: "export {}; function f(window: { a: number }) { return window.a; } const self = { b: 1 }; self.b;",
	},
	{ id: "G10", code: "[1].map((x) => x);" },
	{
		id: "G11",
		code: "// RegExp globalThis['RegExp'] Reflect.get eval constructor __proto__\nconst a = 1;",
	},
	{ id: "G13", code: 'const m = import("./devtools");' },
	{ id: "G12", code: 'const r = /a/g; r.exec("a"); r.lastIndex = 0; "a".replace(r, "b");' },
	{
		id: "G14",
		code: 'const a = typeof window; window.localStorage.getItem("a"); globalThis.fetch("x"); self.postMessage(1); window.addEventListener("x", () => {}); window.innerWidth; window.matchMedia("(a)");',
	},
	{
		id: "G15",
		code: `${PRELUDE} s.match(/a/); s.matchAll(/a/g); s.search(/a/); s.replace(/a/g, "b"); s.replaceAll("a", "b"); s.split(","); /a/.exec("x"); /a/.test("x");`,
	},
	{
		id: "G16",
		code: "class X { test() { return 1; } split() { return 2; } } const o = { test: 1, search: 2, replace: 3 }; interface I { exec(): void; match: string }",
	},
	{
		id: "G17",
		code: 'declare const a: number[]; declare const r: Record<string, number>; declare const k: string; a[0]; a[a.length - 1]; r[k]; r["x"];',
	},
	{
		id: "G18",
		code: 'const a = Symbol("x"); class I { [Symbol.iterator]() { return [][Symbol.iterator](); } } Symbol.asyncIterator;',
	},
	{
		id: "G19",
		code: 'declare const s: string; const SEP = ","; const RE = /a/g; s.split(SEP); s.replace(RE, ""); s.replaceAll("a", "b"); s.split(/,/);',
	},
	{
		id: "G20",
		code: "declare const o: { a: number; b: number }; const { a, b: c } = o; ({ a: o.a } = o);",
	},
	{
		id: "G21",
		code: 'function f(match: (x: string) => string) { return match("a"); } const test = (x: number) => x; test(1);',
	},
	{
		id: "G22",
		code: 'declare const flag: boolean; declare const s: string; const o: Record<string, number> = {}; const k = flag ? "a" : "b"; o[k]; o["x" + 1]; o[flag ? "p" : "q"]; s[0];',
	},
	{
		id: "G23",
		code: "const a = String(1); const b = String.raw`x`; const c = String.fromCharCode(65);",
	},
	{ id: "G24", code: "const r = new RegExp(String.raw`a+`, `g`); r.test(`aa`);" },
	{
		id: "G25",
		code: `${PRELUDE} declare const k: "trim" | "slice"; s[k ?? "trim"]; s[k || "slice"]; s.trim();`,
	},
];
