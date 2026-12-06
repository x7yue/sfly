import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ALLOW } from "./support/reference-tree-allowlist.js";
import {
	type AllowEntry,
	applyAllow,
	listTreeFiles,
	scanCode,
	scanTree,
} from "./support/reference-tree-check.js";

// 一张只有一项的小允许表，配合几段小代码，检查两种报错各自在什么时候出现。
const SMALL: readonly AllowEntry[] = [{ file: "a.ts", rule: "RM3", text: "o.test", count: 1 }];
const DECL = "declare const o: { test: unknown; exec: unknown };\n";
const problemsOf = (body: string): string[] => applyAllow(scanCode(DECL + body), SMALL).problems;

const STALE = "允许项失效，删除或更新：a.ts RM3 「o.test」 应命中 1 次，实际 0 次";

describe("允许表", () => {
	it("A00", () => {
		expect(problemsOf("const a = o.test;")).toEqual([]);
	});
	it("A01", () => {
		expect(problemsOf("const a = o.exec;")).toEqual([
			STALE,
			"新增命中，未在允许表：a.ts:2 RM3 「o.exec」",
		]);
	});
	it("A02", () => {
		expect(problemsOf("const a = o.test;\nconst b = o.exec;")).toEqual([
			"新增命中，未在允许表：a.ts:3 RM3 「o.exec」",
		]);
	});
	it("A03", () => {
		expect(problemsOf("const a = o.test;\nconst b = o.test;")).toEqual([
			"新增命中，未在允许表：a.ts:3 RM3 「o.test」",
		]);
	});
	it("A04", () => {
		expect(problemsOf("const z = 1;")).toEqual([STALE]);
	});
	it("键唯一", () => {
		const keys = ALLOW.map((a) => JSON.stringify([a.file, a.rule, a.text]));
		expect(new Set(keys).size).toBe(keys.length);
	});
});

describe("真实树", () => {
	it("扣掉允许表后零剩余、零失效项", () => {
		const { files, hits } = scanTree();
		expect(files).toBeGreaterThan(0);
		const { left, problems } = applyAllow(hits, ALLOW);
		expect(left).toEqual([]);
		expect(problems).toEqual([]);
	}, 120000);
});

describe("遍历范围", () => {
	const root = mkdtempSync(join(tmpdir(), "tree-"));
	afterAll(() => rmSync(root, { recursive: true, force: true }));
	const put = (path: string): void => {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), "export {};\n");
	};
	const extensions = ["ts", "tsx", "js", "jsx", "mts", "cts", "mjs", "cjs"];
	for (const ext of extensions) put(`apps/a/src/x.${ext}`);
	for (const ext of extensions) put(`packages/b/src/deep/y.${ext}`);
	for (const skipped of [
		"packages/b/src/z.test.ts",
		"packages/b/src/z.spec.ts",
		"packages/b/src/test/w.ts",
		"packages/b/src/__tests__/w.ts",
		"packages/b/src/node_modules/m.ts",
		"packages/b/src/data.json",
		"packages/b/other/o.ts",
	])
		put(skipped);

	it("两个根下的八种扩展名都在，测试文件和其他目录不在", () => {
		const got = listTreeFiles(root)
			.map((f) => relative(root, f))
			.sort();
		const want = [
			...extensions.map((e) => `apps/a/src/x.${e}`),
			...extensions.map((e) => `packages/b/src/deep/y.${e}`),
		].sort();
		expect(got).toEqual(want);
	});
});
