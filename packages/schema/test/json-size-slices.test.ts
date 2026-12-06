import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// 取子串的位置：字符串的处理函数里，创建子串、数组的调用只出现在约定的两处，并且取的范围不超过固定长度。

const read = (name: string): string =>
	readFileSync(fileURLToPath(new URL(`../src/${name}`, import.meta.url)), "utf8");
const sources = { "json-size.ts": read("json-size.ts"), "utf8-bytes.ts": read("utf8-bytes.ts") };

const STATIC_CALLS = new Set([
	"Object.keys",
	"Object.entries",
	"Object.values",
	"Array.from",
	"JSON.parse",
	"JSON.stringify",
	"structuredClone",
]);
const METHOD_CALLS = new Set([
	"slice",
	"substring",
	"substr",
	"split",
	"repeat",
	"padStart",
	"padEnd",
	"replace",
	"replaceAll",
	"concat",
	"join",
	"map",
	"filter",
]);
/** 允许的两处：函数名 → 取子串的实参文字。 */
const ALLOWED: Record<string, string> = {
	jsonRangeBytes: "value.slice(at,end)",
	boundedBytes: "value.slice(at,end)",
};

interface Occurrence {
	fn: string;
	what: string;
	args: string;
}

function scan(name: string, text: string): { found: Occurrence[]; ends: Map<string, string> } {
	const file = ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true);
	const found: Occurrence[] = [];
	const ends = new Map<string, string>();
	const visit = (node: ts.Node, fn: string): void => {
		const current = ts.isFunctionDeclaration(node) && node.name ? node.name.text : fn;
		if (ts.isCallExpression(node)) {
			const callee = node.expression;
			const full = callee.getText(file).replace(/\s+/g, "");
			const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
			if (STATIC_CALLS.has(full) || (method !== undefined && METHOD_CALLS.has(method))) {
				found.push({ fn: current, what: full, args: node.getText(file).replace(/\s+/g, "") });
			}
		}
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.name.text === "end" &&
			node.initializer
		) {
			ends.set(current, node.initializer.getText(file).replace(/\s+/g, ""));
		}
		ts.forEachChild(node, (child) => visit(child, current));
	};
	visit(file, "<module>");
	return { found, ends };
}

/** 违反约定的地方（空数组是都符合）。 */
function violations(files: Record<string, string>): string[] {
	const problems: string[] = [];
	for (const [name, text] of Object.entries(files)) {
		const { found, ends } = scan(name, text);
		for (const o of found) {
			if (ALLOWED[o.fn] === undefined) problems.push(`${name}: ${o.fn} 里出现 ${o.what}`);
			else if (!o.args.endsWith(`${ALLOWED[o.fn]})`) && !o.args.includes(ALLOWED[o.fn] as string)) {
				problems.push(`${name}: ${o.fn} 里 ${o.args} 的范围不对`);
			}
		}
		for (const fn of Object.keys(ALLOWED)) {
			if (found.some((o) => o.fn === fn) && !(ends.get(fn) ?? "").includes("UTF8_CHUNK_UNITS")) {
				problems.push(`${name}: ${fn} 里取子串的结束位置没有受固定长度限制`);
			}
		}
	}
	return problems;
}

describe("字符串处理函数里取子串的位置", () => {
	it("符合约定", () => {
		expect(violations(sources)).toEqual([]);
	});

	it("扫描能找到约定的两处", () => {
		const found = Object.entries(sources).flatMap(([name, text]) => scan(name, text).found);
		expect(found.map((o) => o.fn).sort()).toEqual(["boundedBytes", "jsonRangeBytes"]);
	});

	it("取子串的范围不受固定长度限制会被查出来", () => {
		const text = sources["json-size.ts"].replace(
			"chunkBytes(value.slice(at, end))",
			"chunkBytes(value.slice(at, to))",
		);
		expect(text).not.toBe(sources["json-size.ts"]);
		expect(violations({ ...sources, "json-size.ts": text }).length).toBeGreaterThan(0);
	});

	it("结束位置不受固定长度限制会被查出来", () => {
		const text = sources["json-size.ts"].replace("at + UTF8_CHUNK_UNITS", "to");
		expect(text).not.toBe(sources["json-size.ts"]);
		expect(violations({ ...sources, "json-size.ts": text }).length).toBeGreaterThan(0);
	});

	it("别的函数里创建子串或数组会被查出来", () => {
		const text = `${sources["json-size.ts"]}\nfunction extra(value: string) { return value.split(""); }\n`;
		expect(violations({ ...sources, "json-size.ts": text })).toContain(
			"json-size.ts: extra 里出现 value.split",
		);
	});
});
