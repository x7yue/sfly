import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// 对 resolve.ts 的源码做静态检查，按语法树里的位置比较，不按行号。

const SOURCE = fileURLToPath(new URL("../src/resolve.ts", import.meta.url));
const source = readFileSync(SOURCE, "utf8");

const MEASURE_FUNCTIONS = ["measureEmbedded", "measureContainer"];
const BUILD_FUNCTIONS = ["joinFragments", "copyContainer"];
/** 约定的函数。 */
const CHARGE_FUNCTIONS = ["resolveLeaf", "joinFragments", "copyContainer"];

const STATIC_CALLS = new Set([
	"Object.keys",
	"Object.entries",
	"Object.values",
	"Object.getOwnPropertyNames",
	"Reflect.ownKeys",
	"Object.fromEntries",
	"Object.assign",
	"structuredClone",
	"JSON.parse",
	"JSON.stringify",
	"Array.from",
	"Array.of",
]);
const METHOD_CALLS = new Set([
	"map",
	"flatMap",
	"filter",
	"slice",
	"splice",
	"concat",
	"flat",
	"fill",
	"push",
	"unshift",
	"join",
	"repeat",
	"padStart",
	"padEnd",
	"replace",
	"replaceAll",
	"split",
	"substring",
	"substr",
]);
/** 这些函数里允许出现的一处：从文字里取出引用的路径。 */
const EXCEPTIONS: Record<string, readonly string[]> = { nextReference: ["slice"] };

interface Occurrence {
	what: string;
	at: number;
	fn: string;
}

function functionName(node: ts.Node): string | undefined {
	if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
	return undefined;
}

/** 解析一份源码：列出相关调用，以及每个调用所在的顶层函数。 */
function scan(text: string): {
	allocations: Occurrence[];
	charges: Occurrence[];
	probes: Occurrence[];
} {
	const file = ts.createSourceFile("resolve.ts", text, ts.ScriptTarget.ES2022, true);
	const allocations: Occurrence[] = [];
	const charges: Occurrence[] = [];
	const probes: Occurrence[] = [];

	const enclosing = (node: ts.Node): string => {
		for (let current: ts.Node | undefined = node; current; current = current.parent) {
			const name = functionName(current);
			if (name !== undefined) return name;
			if (ts.isClassDeclaration(current) && current.name) return `class ${current.name.text}`;
		}
		return "<module>";
	};

	const visit = (node: ts.Node): void => {
		const at = node.getStart(file);
		if (ts.isCallExpression(node)) {
			const callee = node.expression;
			const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText(file);
			const full = callee.getText(file).replace(/\s+/g, "");
			if (name === "charge") charges.push({ what: "charge", at, fn: enclosing(node) });
			else if (name === "onAllocate") probes.push({ what: "onAllocate", at, fn: enclosing(node) });
			else if (STATIC_CALLS.has(full)) allocations.push({ what: full, at, fn: enclosing(node) });
			else if (ts.isPropertyAccessExpression(callee) && METHOD_CALLS.has(name)) {
				allocations.push({ what: `.${name}`, at, fn: enclosing(node) });
			}
		} else if (ts.isNewExpression(node) && node.expression.getText(file) === "Array") {
			allocations.push({ what: "new Array", at, fn: enclosing(node) });
		} else if (ts.isSpreadElement(node) || ts.isSpreadAssignment(node)) {
			allocations.push({ what: "spread", at, fn: enclosing(node) });
		} else if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken &&
			(ts.isStringLiteralLike(node.right) || ts.isTemplateExpression(node.right))
		) {
			allocations.push({ what: "+= string", at, fn: enclosing(node) });
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	return { allocations, charges, probes };
}

/** 约定的检查：返回违反了哪几条（空数组是都符合）。 */
function violations(text: string): string[] {
	const { allocations, charges, probes } = scan(text);
	const found: string[] = [];
	const allowed = (o: Occurrence): boolean =>
		(EXCEPTIONS[o.fn] ?? []).some((method) => o.what === `.${method}`);

	// (a) 部分函数里没有这些调用。
	for (const o of [...allocations, ...charges]) {
		if (MEASURE_FUNCTIONS.includes(o.fn)) found.push(`a: ${o.fn} 里出现 ${o.what}`);
	}
	// (b) 这些调用只出现在约定的函数里。
	for (const o of allocations) {
		if (!BUILD_FUNCTIONS.includes(o.fn) && !allowed(o)) found.push(`b: ${o.fn} 里出现 ${o.what}`);
	}
	// (c) 调用的先后顺序符合约定。
	for (const fn of BUILD_FUNCTIONS) {
		const charge = charges.find((c) => c.fn === fn);
		const probe = probes.find((p) => p.fn === fn);
		if (charge === undefined || probe === undefined) continue;
		if (charge.at > probe.at) found.push(`c: ${fn} 里调用顺序不符`);
		for (const o of allocations.filter((a) => a.fn === fn)) {
			if (o.at < charge.at) found.push(`c: ${fn} 里 ${o.what} 的位置不符（一）`);
			if (o.at < probe.at) found.push(`c: ${fn} 里 ${o.what} 的位置不符（二）`);
		}
	}
	// (d) 各函数里的调用个数符合约定。
	for (const fn of CHARGE_FUNCTIONS) {
		const count = charges.filter((c) => c.fn === fn).length;
		if (count !== 1) found.push(`d: ${fn} 里 charge 出现 ${count} 处`);
	}
	for (const c of charges) {
		if (!CHARGE_FUNCTIONS.includes(c.fn)) found.push(`d: ${c.fn} 里出现 charge`);
	}
	for (const fn of BUILD_FUNCTIONS) {
		if (!probes.some((p) => p.fn === fn)) found.push(`d: ${fn} 里缺少 onAllocate 调用`);
	}
	return found;
}

/** 改一份源码：必须真的改到了。 */
function change(from: string, to: string): string {
	expect(source.includes(from), from).toBe(true);
	return source.replace(from, to);
}

describe("源码的写法符合约定", () => {
	it("resolve.ts 的写法符合约定", () => {
		expect(violations(source)).toEqual([]);
	});

	it("能找到约定的调用", () => {
		const { allocations, charges, probes } = scan(source);
		expect(allocations.some((a) => a.fn === "copyContainer" && a.what === "Object.keys")).toBe(
			true,
		);
		expect(allocations.some((a) => a.fn === "joinFragments" && a.what === ".join")).toBe(true);
		expect(charges.map((c) => c.fn).sort()).toEqual([...CHARGE_FUNCTIONS].sort());
		expect(probes.map((p) => p.fn).sort()).toEqual([...BUILD_FUNCTIONS].sort());
	});
});

describe("违反约定的写法会被查出来", () => {
	const CHARGE_AND_PROBE = "\tbudget.charge(size.bytes);\n\tbudget.onAllocate(size.count);\n";
	const BUILD =
		"\tconst target: unknown[] | Record<string, unknown> = array ? new Array(size.count) : {};\n";

	it("容器的调用顺序被改动（一）", () => {
		const text = change(CHARGE_AND_PROBE, "").replace(BUILD, `${BUILD}${CHARGE_AND_PROBE}`);
		expect(violations(text).some((v) => v.startsWith("c:"))).toBe(true);
	});

	it("容器的调用顺序被改动（二）", () => {
		const text = change(CHARGE_AND_PROBE, "\tbudget.charge(size.bytes);\n").replace(
			BUILD,
			`${BUILD}\tbudget.onAllocate(size.count);\n`,
		);
		expect(violations(text).some((v) => v.startsWith("c:"))).toBe(true);
	});

	it("容器的调用顺序被改动（三）", () => {
		const text = change(
			CHARGE_AND_PROBE,
			"\tbudget.onAllocate(size.count);\n\tbudget.charge(size.bytes);\n",
		);
		expect(violations(text)).toContain("c: copyContainer 里调用顺序不符");
	});

	it("去掉容器里的一处调用", () => {
		const text = change(CHARGE_AND_PROBE, "\tbudget.onAllocate(size.count);\n");
		expect(violations(text)).toContain("d: copyContainer 里 charge 出现 0 处");
	});

	it("容器的处理函数里新增取键调用", () => {
		const text = change(
			"\tlet bytes = 2;\n\tlet count = 0;\n\tfor (const key in source) {",
			"\tlet bytes = 2;\n\tlet count = 0;\n\tObject.entries(source);\n\tfor (const key in source) {",
		);
		const found = violations(text);
		expect(found.some((v) => v.startsWith("a: measureContainer"))).toBe(true);
		expect(found.some((v) => v.startsWith("b: measureContainer"))).toBe(true);
	});

	it("容器的处理函数里新增一处调用", () => {
		const text = change(
			"\tlet bytes = 2;\n\tlet count = 0;\n\tfor (const key in source) {",
			"\tlet bytes = 2;\n\tlet count = 0;\n\tbudget.charge(0);\n\tfor (const key in source) {",
		);
		const found = violations(text);
		expect(found.some((v) => v.startsWith("a: measureContainer"))).toBe(true);
		expect(found.some((v) => v.startsWith("d: measureContainer"))).toBe(true);
	});

	it("内嵌引用的处理函数里新增收集调用", () => {
		const text = change(
			"\tlet bytes = 2;\n\tlet units = 0;\n",
			"\tlet bytes = 2;\n\tlet units = 0;\n\tconst collected: string[] = [];\n\tcollected.push(text);\n",
		);
		expect(violations(text).some((v) => v.startsWith("a: measureEmbedded"))).toBe(true);
	});

	it("约定之外的函数里新增调用", () => {
		const text = change(
			"function store(",
			"function store2(frame: Frame) { return [...frame.keys ?? []]; }\n\nfunction store(",
		);
		expect(violations(text).some((v) => v.startsWith("b: store2"))).toBe(true);
	});

	it("同一函数里重复的调用", () => {
		const text = change(
			"\tbudget.charge(size.bytes);\n\tbudget.onAllocate(size.units);",
			"\tbudget.charge(size.bytes);\n\tbudget.charge(0);\n\tbudget.onAllocate(size.units);",
		);
		expect(violations(text)).toContain("d: joinFragments 里 charge 出现 2 处");
	});
});

void functionName;
