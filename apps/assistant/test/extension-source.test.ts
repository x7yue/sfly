// 扩展源码的形式检查（test/support/extension-guard.ts）。
//
// 查什么：扩展目录（src/extension/）下的全部源码只用规定的写法。入口只有一个、事件注册只有 `pi.on("<字面量>", H)`
// 一种，H 是带一个 try 的内联函数或目录内顶层函数声明的工厂（S1）；pi 只调清单里的方法（E1）；工厂是唯一的、不被改写的
// 函数声明（E2）；process、globalThis、global、console 只有规定的写法（E3）；导入只有规定的模块、没有动态代码（E4）；
// 没有其他监听方法（E5）；命名空间导入的名字只作点号成员访问的对象（E6）；没有下标写入（E7）；catch 不读异常（G1、G2）；promise 的失败回调是零参数的内联函数（G3）；输出调用的实参是字面量或
// 封闭的 Code（O1）；throw 只抛字面量（T1）。pi、工厂、全局对象都经类型检查器按符号判断，不按名字文字。
// 宿主侧的远程工具文件（src/remote-tools.ts）只查 E1、E3、E4 的动态代码部分和 E5。
//
// 不查什么：只看源码的写法，不看运行时的值；相对导入解析到扩展目录之外的文件不纳入（那是宿主侧的代码）；O1 认的输出调用是
// 直接写出的 `log(…)`、`die(…)`、`process.stderr.write(…)`、`console.<方法>(…)`，经依赖对象传进来的函数由参数类型 Code
// 约束。运行时实际写出的内容由会话输出的测试（session-output.test.ts）另外检查。
//
// 每个夹具的预期规则在下面以编号为键的表里；变异放松一类写法（或整条规则），表里列出它让哪些夹具不再报。源码变异在真实的
// 扩展源码上改出一处违规写法，检查必须报出对应的规则。
//
// 导入的各种写法（改名导入、命名空间导入、默认导入、经一层 `export { … } from` 或 `export * from` 再导入、内层作用域遮蔽同名
// 绑定）由 P100–P113、N22–N35、HP12–HP21、HN04–HN07 覆盖：红例在关掉对应规则的变异（MG29–MG33、MH1–MH3）下变绿，绿例
// 平时就不报。MG34、MH6 只关掉按符号找来源报出的那些，列出的夹具只靠这一步才报。MG24 把工厂换成按名字找，找不到命名空间
// 和再导出背后的工厂，这些写法只剩 S1，说明工厂必须按符号解析。全局对象的名字本身不许声明（P77、P112、HP21），所以遮蔽
// process、globalThis 的写法没有绿例。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
	guard,
	guardHost,
	type Mutation,
	type Rule,
	readSources,
	type Violation,
} from "./support/extension-guard.js";

const FIXTURES = join(import.meta.dirname, "fixtures", "extension-guard");
const SRC = join(import.meta.dirname, "..", "src");

/** 一个目录下的夹具，按编号分组（`P90.ts` 和它的伴随文件 `P90.lib.ts` 是一组）。 */
function fixtures(dir: string): Map<string, Record<string, string>> {
	const groups = new Map<string, Record<string, string>>();
	for (const [name, text] of Object.entries(readSources(join(FIXTURES, dir))).sort()) {
		const id = name.slice(0, name.indexOf("."));
		groups.set(id, { ...groups.get(id), [name]: text });
	}
	return groups;
}

const rulesOf = (violations: readonly Violation[]): Rule[] =>
	[...new Set(violations.map((v) => v.rule))].sort();

const range = (prefix: string, from: number, to: number): string[] =>
	Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${String(from + i).padStart(2, "0")}`);

/** 扩展目录的夹具和各自的预期规则（反例为空）。 */
const EXPECTED: Record<string, readonly Rule[]> = {
	P01: ["G1"],
	P02: ["G1"],
	P03: ["G1"],
	P04: ["G1"],
	P05: ["G2"],
	P06: ["G2"],
	P07: ["G2"],
	P08: ["G2", "O1"],
	P09: ["G2", "O1"],
	P10: ["G2", "O1"],
	P11: ["G2"],
	P12: ["G2"],
	P13: ["G2", "T1"],
	P14: ["G2"],
	P15: ["G2", "O1"],
	P16: ["G2"],
	P17: ["G2"],
	P18: ["G3", "O1"],
	P19: ["G3"],
	P20: ["G3"],
	P21: ["E3", "E5"],
	P22: ["O1"],
	P23: ["O1"],
	P24: ["G2", "T1"],
	P25: ["T1"],
	P26: ["S1"],
	P27: ["S1"],
	P28: ["S1"],
	P29: ["S1"],
	P30: ["G2"],
	P31: ["G2", "O1"],
	P32: ["O1"],
	P33: ["G2"],
	P34: ["G2"],
	P35: ["G2"],
	P36: ["S1"],
	P37: ["S1"],
	P38: ["S1"],
	P39: ["S1"],
	P40: ["S1"],
	P41: ["S1"],
	P42: ["S1"],
	P43: ["S1"],
	P44: ["S1"],
	P45: ["S1"],
	P46: ["S1"],
	P47: ["S1"],
	P48: ["S1"],
	P49: ["E1", "E5"],
	P50: ["E1", "E5"],
	P51: ["E1", "E5"],
	P52: ["E1", "E5"],
	P53: ["E1", "E5"],
	P54: ["E1", "E5"],
	P55: ["E5"],
	P56: ["E3", "E5"],
	P57: ["E3", "E5"],
	P58: ["E3", "E5"],
	P59: ["E3", "E5"],
	P60: ["E3", "E5"],
	P61: ["E3", "E5"],
	P62: ["E2"],
	P63: ["E2", "S1"],
	P64: ["E2"],
	P65: ["E2", "S1"],
	P66: ["E1"],
	P67: ["E1"],
	P68: ["E1"],
	P69: ["E1"],
	P70: ["E1", "E5"],
	P71: ["E1", "E5"],
	P72: ["E1"],
	P73: ["E4"],
	P74: ["E3", "E4", "E5"],
	P75: ["E4"],
	P76: ["E4"],
	P77: ["E3"],
	P78: ["E3"],
	P79: ["E3"],
	P80: ["E3"],
	P81: ["E3", "E5"],
	P82: ["E1"],
	P83: ["E4"],
	P84: ["E1", "E4"],
	P85: ["E5"],
	P86: ["E1", "E5"],
	P87: ["E3"],
	P88: ["E3"],
	P89: ["E2"],
	P90: ["E2"],
	P91: ["S1"],
	P92: ["E5", "S1"],
	P93: ["S1"],
	P94: ["S1"],
	P95: ["S1"],
	P96: ["E3"],
	P97: ["E5"],
	P98: ["E3"],
	P99: ["E4"],
	P100: ["E5"],
	P101: ["E3"],
	P102: ["E2"],
	P103: ["E5"],
	P104: ["E3"],
	P105: ["E4"],
	P106: ["E2"],
	P107: ["E2"],
	P108: ["E5"],
	P109: ["E3"],
	P110: ["E1"],
	P111: ["E2"],
	P112: ["E3"],
	P113: ["E2"],
	P114: ["E6", "E7"],
	P115: ["E6", "E7"],
	P116: ["E6", "E7"],
	P117: ["E2", "E6"],
	P118: ["E6"],
	P119: ["E4", "E6"],
	P120: ["E6"],
	P121: ["E6", "E7"],
	P122: ["E6", "E7"],
	P123: ["E6", "E7"],
	P124: ["E6"],
	P125: ["E6"],
	P126: ["E6"],
	P127: ["E6"],
	P128: ["E6"],
	P129: ["E7"],
	P130: ["E7"],
	P131: ["E7"],
	P132: ["E7"],
	P133: ["E7"],
	P134: ["E7"],
	...Object.fromEntries(range("N", 1, 38).map((id) => [id, []])),
};

/** 扩展目录的变异：放松的写法类别（或规则），和因此不再报的夹具。 */
const MUTATIONS: Record<string, readonly [readonly Mutation[], readonly string[]]> = {
	MG1: [["entry-body"], ["P26", "P27", "P28", "P29", "P36", "P43", "P48"]],
	MG2: [["catch-pattern"], ["P01", "P02", "P03", "P04"]],
	MG3: [["catch-initializer"], ["P05", "P06"]],
	MG4: [["catch-argument"], ["P07", "P35"]],
	MG5: [["catch-template"], ["P33"]],
	MG6: [["catch-property"], ["P34"]],
	MG7: [["catch-spread"], ["P11", "P12"]],
	MG8: [["catch-void"], ["P35"]],
	MG9: [["promise-callback"], ["P19", "P20"]],
	MG10: [["process-listener"], ["P21", "P56", "P57", "P59", "P60", "P81"]],
	MG11: [["output-argument"], ["P22", "P23"]],
	MG12: [["throw-form"], ["P25"]],
	MG13: [["register-form"], [...range("P", 36, 48), "P95"]],
	MG14: [["factory-return"], ["P37", "P42", "P44", "P47"]],
	MG15: [["factory-body"], ["P36", "P43", "P48"]],
	MG16: [["factory-later-return"], ["P42", "P43"]],
	MG17: [["pi-subscript"], ["P49"]],
	MG18: [["pi-escape"], ["P50", "P51", "P66", "P67", "P68", "P70", "P71", "P82", "P86", "P110"]],
	MG19: [["pi-method"], ["P69"]],
	MG20: [
		["listener-extra", "pi-listener"],
		["P52", "P53", "P54", "P55", "P57", "P97", "P103"],
	],
	MG21: [
		["global-member"],
		["P21", "P56", "P57", "P59", "P60", "P79", "P80", "P81", "P87", "P88", "P96"],
	],
	MG22: [["global-binding"], ["P61", "P77", "P101", "P104", "P109", "P112"]],
	MG23: [["factory-write"], ["P62", "P90", "P102", "P106", "P107", "P113"]],
	MG24: [["factory-by-name"], ["P62", "P63", "P64", "P65", "P89", "P90", "P111"]],
	MG25: [["factory-duplicate"], ["P64", "P89", "P111"]],
	MG26: [
		["imports", "dynamic"],
		["P73", "P75", "P76", "P83", "P99", "P105"],
	],
	MG27: [["console-binding"], ["P78", "P98"]],
	MG28: [["event-name"], ["P72"]],
	MG29: [["E1"], ["P66", "P67", "P68", "P69", "P72", "P82", "P110"]],
	MG30: [["E2"], ["P62", "P64", "P89", "P90", "P102", "P106", "P107", "P111", "P113"]],
	MG31: [
		["E3"],
		["P77", "P78", "P79", "P80", "P87", "P88", "P96", "P98", "P101", "P104", "P109", "P112"],
	],
	MG32: [["E4"], ["P73", "P75", "P76", "P83", "P99", "P105"]],
	MG33: [["E5"], ["P55", "P85", "P97", "P100", "P103", "P108"]],
	MG34: [["import-source"], ["P100", "P108"]],
	MG35: [["E6"], ["P118", "P120", ...range("P", 124, 128)]],
	MG36: [["E7"], range("P", 129, 134)],
	MG37: [
		["E6", "E7"],
		[...range("P", 114, 116), "P118", "P120", ...range("P", 121, 134)],
	],
};

/** E1–E5 全关（工厂按名字解析）。 */
const MG_ALL: readonly Mutation[] = ["E1", "E2", "E3", "E4", "E5", "factory-by-name"];

/** 工厂在命名空间或再导出背后的夹具：按名字找不到工厂，MG24、MG-ALL 下只剩 S1。 */
const BEHIND_IMPORT = ["P102", "P106", "P107", "P113", "N25", "N29", "N30"];

/** 远程工具文件的夹具和各自的预期规则。 */
const HOST_EXPECTED: Record<string, readonly Rule[]> = {
	HP01: ["E3", "E5"],
	HP02: ["E3"],
	HP03: ["E5"],
	HP04: ["E4"],
	HP05: ["E1"],
	HP06: ["E3"],
	HP07: ["E4"],
	HP08: ["E3"],
	HP09: ["E3"],
	HP10: ["E1"],
	HP11: ["E1"],
	HP12: ["E5"],
	HP13: ["E3"],
	HP14: ["E3"],
	HP15: ["E3"],
	HP16: ["E3"],
	HP17: ["E3"],
	HP18: ["E1"],
	HP19: ["E1"],
	HP20: ["E5"],
	HP21: ["E3"],
	...Object.fromEntries(range("HN", 1, 7).map((id) => [id, []])),
};

const HOST_MUTATIONS: Record<string, readonly [readonly Mutation[], readonly string[]]> = {
	MH1: [["E1"], ["HP05", "HP10", "HP11", "HP18", "HP19"]],
	MH2: [["E3"], ["HP02", "HP06", "HP08", "HP09", ...range("HP", 13, 17), "HP21"]],
	MH3: [["E5"], ["HP03", "HP12", "HP20"]],
	MH4: [["E4"], ["HP04", "HP07"]],
	MH5: [["process-listener"], ["HP01"]],
	MH6: [["import-source"], ["HP12", "HP19", "HP20"]],
	"MH-ALL": [["E1", "E3", "E4", "E5"], range("HP", 1, 21)],
};

/** 红的夹具里，放松之后一条都不报的那些（按编号的数值排序）。 */
function killed(
	groups: Map<string, Record<string, string>>,
	check: typeof guard,
	mutate: readonly Mutation[],
): string[] {
	return [...groups]
		.filter(([, files]) => check(files).length > 0 && check(files, { mutate }).length === 0)
		.map(([id]) => id)
		.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

/** 入口所在的文件和入口函数。 */
function entryOf(files: Readonly<Record<string, string>>) {
	for (const [name, text] of Object.entries(files)) {
		const sf = ts.createSourceFile(name, text, ts.ScriptTarget.ESNext, true);
		const fn = sf.statements.find(
			(s): s is ts.FunctionDeclaration =>
				ts.isFunctionDeclaration(s) &&
				(ts.getModifiers(s) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword),
		);
		if (fn?.body) return { name, text, sf, body: fn.body };
	}
	return undefined;
}

/** 把一个节点的源码换成别的文字。 */
function replaceNode(
	files: Readonly<Record<string, string>>,
	name: string,
	node: ts.Node,
	text: string,
): Record<string, string> {
	const source = files[name] ?? "";
	const sf = node.getSourceFile();
	return {
		...files,
		[name]: source.slice(0, node.getStart(sf)) + text + source.slice(node.getEnd()),
	};
}

/** 在入口文件末尾附加代码（没有入口时另加一个文件）。 */
function append(files: Readonly<Record<string, string>>, code: string): Record<string, string> {
	const name = entryOf(files)?.name ?? "added.ts";
	return { ...files, [name]: `${files[name] ?? ""}\n${code}\n` };
}

/** 在入口的 try 块（没有 try 时是函数体）开头插入代码；没有入口时另加一个入口。 */
function insert(
	files: Readonly<Record<string, string>>,
	code: string,
	tail = "",
): Record<string, string> {
	const entry = entryOf(files);
	if (entry === undefined) {
		return append(
			files,
			`export default function (pi: unknown) {\n\ttry {\n${code}\n\t} catch {\n\t\tthrow new Error("init-failed");\n\t}\n}\n${tail}`,
		);
	}
	const first = entry.body.statements[0];
	const block = first && ts.isTryStatement(first) ? first.tryBlock : entry.body;
	const at = block.getStart(entry.sf) + 1;
	const text = `${entry.text.slice(0, at)}\n${code}\n${entry.text.slice(at)}`;
	return { ...files, [entry.name]: tail ? `${text}\n${tail}\n` : text };
}

/** 节点之下第一个满足条件的节点。 */
function findNode<T extends ts.Node>(root: ts.Node, test: (n: ts.Node) => n is T): T | undefined {
	let found: T | undefined;
	const walk = (n: ts.Node) => {
		if (found !== undefined) return;
		if (test(n)) found = n;
		else n.forEachChild(walk);
	};
	walk(root);
	return found;
}

/** 压缩事件注册的工厂：声明它的文件和它在那里的名字。 */
function compactionFactory(files: Readonly<Record<string, string>>) {
	const entry = entryOf(files);
	if (entry === undefined) return undefined;
	const site = findNode(entry.body, (n): n is ts.CallExpression => {
		if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return false;
		const event = n.arguments[0];
		return (
			n.expression.name.text === "on" &&
			event !== undefined &&
			ts.isStringLiteral(event) &&
			event.text === "session_before_compact"
		);
	});
	const handler = site?.arguments[1];
	if (!(handler && ts.isCallExpression(handler) && ts.isIdentifier(handler.expression))) {
		return undefined;
	}
	const local = handler.expression.text;
	const spec = findNode(
		entry.sf,
		(n): n is ts.ImportSpecifier => ts.isImportSpecifier(n) && n.name.text === local,
	);
	const name = spec ? (spec.propertyName ?? spec.name).text : local;
	for (const [file, text] of Object.entries(files)) {
		const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
		if (sf.statements.some((s) => ts.isFunctionDeclaration(s) && s.name?.text === name)) {
			return { file, name };
		}
	}
	return undefined;
}

/** 源码变异：在真实的扩展源码上改出的违规写法，和检查必须报出的规则。 */
const SOURCE_MUTATIONS: Record<
	string,
	readonly [Rule, (files: Readonly<Record<string, string>>) => Record<string, string>]
> = {
	SM1: [
		"G2",
		(files) => {
			const entry = entryOf(files);
			const first = entry?.body.statements[0];
			const clause = first && ts.isTryStatement(first) ? first.catchClause : undefined;
			if (entry === undefined || clause === undefined) {
				return append(
					files,
					"function check() {\n\ttry {\n\t\treturn 1;\n\t} catch (error) {\n\t\treturn String(error);\n\t}\n}",
				);
			}
			return replaceNode(
				files,
				entry.name,
				clause,
				'catch (error) {\n\t\tvoid String(error);\n\t\tthrow new Error("init-failed");\n\t}',
			);
		},
	],
	SM2: [
		"O1",
		(files) => {
			for (const [name, text] of Object.entries(files)) {
				const sf = ts.createSourceFile(name, text, ts.ScriptTarget.ESNext, true);
				const code = sf.statements.find(
					(s): s is ts.TypeAliasDeclaration =>
						ts.isTypeAliasDeclaration(s) && s.name.text === "Code",
				);
				if (code) return replaceNode(files, name, code.type, `${code.type.getText(sf)} | string`);
			}
			return append(files, "type Code = string;");
		},
	],
	SM3: [
		"T1",
		(files) => {
			const entry = entryOf(files);
			const statement = entry && findNode(entry.body, ts.isThrowStatement);
			if (entry === undefined || statement === undefined) {
				return append(files, "function fail(): never {\n\tthrow new Error(String(Date.now()));\n}");
			}
			return replaceNode(files, entry.name, statement, "throw new Error(String(Date.now()));");
		},
	],
	SM4: ["E1", (files) => insert(files, 'pi["on"]("message_end", async () => {\n\twork();\n});')],
	SM5: ["E3", (files) => insert(files, 'process.on("uncaughtException", () => undefined);')],
	SM6: [
		"E2",
		(files) => {
			const factory = compactionFactory(files);
			if (factory) {
				return {
					...files,
					[factory.file]: `${files[factory.file]}\n${factory.name} = () => async () => undefined;\n`,
				};
			}
			return insert(
				files,
				'pi.on("session_before_compact", make());',
				"function make() {\n\treturn async () => {\n\t\ttry {\n\t\t\treturn undefined;\n\t\t} catch {\n\t\t\treturn undefined;\n\t\t}\n\t};\n}\nmake = () => async () => undefined;",
			);
		},
	],
	SM7: [
		"E1",
		(files) =>
			insert(
				files,
				'const listen = pi.on.bind(pi);\nlisten("message_end", async () => undefined);',
			),
	],
	SM8: [
		"E1",
		(files) =>
			insert(files, "forward(pi);", "function forward(target: unknown) {\n\treturn target;\n}"),
	],
	SM9a: [
		"E7",
		(files) => append(files, 'const slots: Record<string, number> = {};\nslots["a"] = 1;'),
	],
	SM9b: [
		"E6",
		(files) => append(files, 'import * as space from "./log.js";\nconst bag = [space];'),
	],
};

/** 变异之后多出来的结果的规则（按文件、规则、源码文字比较，不看行号）。 */
function addedRules(before: readonly Violation[], after: readonly Violation[]): Rule[] {
	const key = (v: Violation) => `${v.file}\0${v.rule}\0${v.text}`;
	const counts = new Map<string, number>();
	for (const v of before) counts.set(key(v), (counts.get(key(v)) ?? 0) + 1);
	const out: Rule[] = [];
	for (const v of after) {
		const n = counts.get(key(v)) ?? 0;
		if (n > 0) counts.set(key(v), n - 1);
		else out.push(v.rule);
	}
	return out;
}

describe("扩展目录", () => {
	const groups = new Map([...fixtures("pos"), ...fixtures("neg")]);

	it("源码 X1", () => {
		expect(guard(readSources(join(SRC, "extension"))), "X1").toEqual([]);
	});

	it("夹具 F1", () => {
		expect([...groups.keys()].sort(), "F1").toEqual(Object.keys(EXPECTED).sort());
	});

	it.each(Object.entries(EXPECTED))("夹具 %s", (id, rules) => {
		expect(rulesOf(guard(groups.get(id) ?? {})), id).toEqual(rules);
	});

	it.each(Object.entries(MUTATIONS))("变异 %s", (id, [mutate, expected]) => {
		expect(killed(groups, guard, mutate), id).toEqual(expected);
	});

	it("变异 MG-ALL", () => {
		for (const id of [...range("P", 49, 90), ...range("P", 100, 113)]) {
			const left = BEHIND_IMPORT.includes(id) ? ["S1"] : [];
			expect(rulesOf(guard(groups.get(id) ?? {}, { mutate: MG_ALL })), id).toEqual(left);
		}
	});

	it("变异 MG24 绿例", () => {
		for (const id of BEHIND_IMPORT.filter((id) => id.startsWith("N"))) {
			expect(rulesOf(guard(groups.get(id) ?? {}, { mutate: ["factory-by-name"] })), id).toEqual([
				"S1",
			]);
		}
	});

	it.each(Object.entries(SOURCE_MUTATIONS))("变异 %s", (id, [rule, mutate]) => {
		const files = readSources(join(SRC, "extension"));
		expect(addedRules(guard(files), guard(mutate(files))), id).toContain(rule);
	});
});

describe("远程工具文件", () => {
	const groups = new Map([...fixtures("host/pos"), ...fixtures("host/neg")]);

	it("源码 X2", () => {
		const text = readFileSync(join(SRC, "remote-tools.ts"), "utf8");
		expect(guardHost({ "remote-tools.ts": text }), "X2").toEqual([]);
	});

	it("夹具 F2", () => {
		expect([...groups.keys()].sort(), "F2").toEqual(Object.keys(HOST_EXPECTED).sort());
	});

	it.each(Object.entries(HOST_EXPECTED))("夹具 %s", (id, rules) => {
		expect(rulesOf(guardHost(groups.get(id) ?? {})), id).toEqual(rules);
	});

	it.each(Object.entries(HOST_MUTATIONS))("变异 %s", (id, [mutate, expected]) => {
		expect(killed(groups, guardHost, mutate), id).toEqual(expected);
	});
});
