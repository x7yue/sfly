// 表定义分在 src/db 下几个文件里，schema.ts 只汇总（#844）。漏了或者绕成圈不会马上出错，这里守着：
// - 每个 *-schema.ts 都要由 schema.ts 转出：drizzle-kit 和 database.ts 只从 schema.ts 读，漏转出的表不会生成迁移；
// - 表定义的文件之间不能循环导入，也不能反过来从 schema.ts 取（它转出它们自己），按外键分层，只引用前面的。
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const dir = join(import.meta.dirname, "..", "src", "db");
const read = (file: string) => readFileSync(join(dir, file), "utf8");
const schemaFiles = readdirSync(dir).filter((file) => file.endsWith("-schema.ts"));
/** 一个文件从同一个目录 import 的文件名。 */
const importsOf = (file: string) =>
	[...read(file).matchAll(/^import[^;]*?from "\.\/([\w-]+)\.js";/gms)].map(
		(match) => `${match[1]}.ts`,
	);

describe("表定义的文件", () => {
	it("每个 *-schema.ts 都由 schema.ts 转出", () => {
		const exported = [...read("schema.ts").matchAll(/^export \* from "\.\/([\w-]+)\.js";/gm)].map(
			(match) => `${match[1]}.ts`,
		);
		expect(schemaFiles.length).toBeGreaterThan(5);
		expect([...exported].sort()).toEqual([...schemaFiles].sort());
	});

	it("互相之间没有循环导入，也不从 schema.ts 取", () => {
		const files = [...schemaFiles, "columns.ts"];
		const edges = new Map(files.map((file) => [file, importsOf(file)]));
		for (const [file, to] of edges) expect(to, file).not.toContain("schema.ts");
		const done = new Set<string>();
		const visit = (file: string, path: string[]) => {
			if (path.includes(file)) throw new Error(`循环导入：${[...path, file].join(" → ")}`);
			if (done.has(file)) return;
			for (const to of edges.get(file) ?? []) visit(to, [...path, file]);
			done.add(file);
		};
		for (const file of files) visit(file, []);
	});

	it("没有带行号引用 schema.ts 的地方：它只剩汇总，表在各个 *-schema.ts 里", () => {
		// git grep：有匹配退出 0，没有退出 1，别的是出错。
		const found = spawnSync("git", ["grep", "-n", "-E", "(^|[^-A-Za-z])schema\\.ts:[0-9]"], {
			cwd: join(import.meta.dirname, "..", "..", ".."),
			encoding: "utf8",
		});
		if (found.status !== 0 && found.status !== 1) throw new Error(`git grep 失败：${found.stderr}`);
		expect(found.stdout).toBe("");
	});
});
