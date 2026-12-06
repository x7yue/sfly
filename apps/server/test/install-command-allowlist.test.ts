// 安装命令写法检查的登记表：契约，以及对仓库里现有文件的结果。
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { ALLOW } from "./support/install-command-allowlist.js";
import {
	type AllowEntry,
	applyAllow,
	checkSource,
	checkTree,
	type Finding,
	type Kind,
} from "./support/install-command-form.js";

const repoRoot = resolve(import.meta.dirname, "../../..");

const hit = (file: string, text: string, line = 1, kind: Kind = "无法证明"): Finding => ({
	file,
	line,
	kind,
	text,
});
const entry = (file: string, text: string, count = 1): AllowEntry => ({ file, text, count });

interface Contract {
	name: string;
	found: Finding[];
	allow: AllowEntry[];
	expects: string[];
	forbids?: string[];
}

const CONTRACTS: Contract[] = [
	{
		name: "A00 原样：不红",
		found: [hit("x.md", "t1"), hit("y.sh", "t2"), hit("y.sh", "t2", 2)],
		allow: [entry("x.md", "t1"), entry("y.sh", "t2", 2)],
		expects: [],
		forbids: ["新增命中", "允许项失效", "写法不合格"],
	},
	{
		name: "A01 旧命中被替换：同时报新增和失效",
		found: [hit("x.md", "t1 改过")],
		allow: [entry("x.md", "t1")],
		expects: ["新增命中，未在允许表：x.md:1 「t1 改过」", "允许项失效，删除或更新：x.md 「t1」"],
	},
	{
		name: "A02 新增命中",
		found: [hit("x.md", "t1"), hit("x.md", "t9", 5)],
		allow: [entry("x.md", "t1")],
		expects: ["新增命中，未在允许表：x.md:5 「t9」"],
		forbids: ["允许项失效"],
	},
	{
		name: "A03 同一文本多出一次",
		found: [hit("x.md", "t1"), hit("x.md", "t1", 7)],
		allow: [entry("x.md", "t1")],
		expects: ["新增命中，未在允许表：x.md:7 「t1」"],
		forbids: ["允许项失效"],
	},
	{
		name: "A04 次数少了",
		found: [hit("x.md", "t1")],
		allow: [entry("x.md", "t1", 2)],
		expects: ["允许项失效，删除或更新：x.md 「t1」 允许 2 处，实际 1 处"],
		forbids: ["新增命中"],
	},
	{
		name: "A05 命中没了",
		found: [],
		allow: [entry("x.md", "t1")],
		expects: ["允许项失效，删除或更新：x.md 「t1」 允许 1 处，实际 0 处"],
	},
	{
		name: "A06 登记表里同一项写了两次",
		found: [hit("x.md", "t1")],
		allow: [entry("x.md", "t1"), entry("x.md", "t1")],
		expects: ["允许项重复：x.md 「t1」"],
	},
	{
		name: "A07 文件级条目（没有文本）不接受",
		found: [hit("x.md", "t1")],
		allow: [{ file: "x.md", count: 1 } as AllowEntry],
		expects: ["允许项不完整"],
	},
	{
		name: "A08 次数写 0 不接受",
		found: [hit("x.md", "t1")],
		allow: [entry("x.md", "t1", 0)],
		expects: ["允许项不完整"],
	},
	{
		name: "A09 写法不合格永远是失败，进了登记表也一样",
		found: [hit("x.md", "t1", 3, "形式")],
		allow: [entry("x.md", "t1")],
		expects: ["写法不合格：x.md:3 「t1」"],
	},
	{
		name: "A10 同一文本在另一个文件里是新命中",
		found: [hit("x.md", "t1"), hit("z.md", "t1", 4)],
		allow: [entry("x.md", "t1")],
		expects: ["新增命中，未在允许表：z.md:4 「t1」"],
	},
];

describe("安装命令写法的登记表：契约", () => {
	for (const c of CONTRACTS) {
		it(c.name, () => {
			const fails = applyAllow(c.found, c.allow);
			for (const e of c.expects)
				expect(
					fails.some((f) => f.includes(e)),
					`缺少失败：${e}\n${fails.join("\n")}`,
				).toBe(true);
			for (const e of c.forbids ?? [])
				expect(
					fails.some((f) => f.includes(e)),
					`不该有的失败：${e}\n${fails.join("\n")}`,
				).toBe(false);
			if (c.expects.length === 0) expect(fails).toEqual([]);
		});
	}
});

const DOC = "docs/guide/install-agent.md";
const SCRIPT = "apps/server/src/agent-binaries/install.sh";
const DOC_COMMAND = "curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --dev\n";

describe("安装命令写法的登记表：仓库里的文件", () => {
	let base: Finding[];
	beforeAll(() => {
		base = checkTree(repoRoot).found;
	});

	// 把一个文件改成 edit 之后的内容，其余文件照旧，再套登记表
	const withEdit = (rel: string, edit: (src: string) => string): string[] => {
		const src = readFileSync(join(repoRoot, rel), "utf8");
		const next = edit(src);
		expect(next, "改动没有生效").not.toBe(src);
		const found = [
			...base.filter((f) => f.file !== rel),
			...checkSource(rel, next).map((x) => ({ ...x, file: rel })),
		];
		return applyAllow(found, ALLOW);
	};

	it("R00 现在的样子：零失败", () => {
		expect(applyAllow(base, ALLOW)).toEqual([]);
	});

	it("R01 文档里一行的写法改了：新增 + 失效", () => {
		const fails = withEdit(DOC, (s) =>
			s.replace(DOC_COMMAND, "curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --dev --slots 2\n"),
		);
		expect(fails.some((f) => f.startsWith(`新增命中，未在允许表：${DOC}`))).toBe(true);
		expect(fails.some((f) => f.startsWith(`允许项失效，删除或更新：${DOC}`))).toBe(true);
	});

	it("R02 文档里多出一行带 {{…}} 的安装命令：新增", () => {
		const fails = withEdit(
			DOC,
			(s) => `${s}\n\`\`\`sh\ncurl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --name z\n\`\`\`\n`,
		);
		expect(fails.some((f) => f.startsWith(`新增命中，未在允许表：${DOC}`))).toBe(true);
		expect(fails.some((f) => f.includes("允许项失效"))).toBe(false);
	});

	it("R03 文档里同一条命令多出一次：次数超了", () => {
		const fails = withEdit(DOC, (s) => `${s}\n\`\`\`sh\n${DOC_COMMAND}\`\`\`\n`);
		expect(fails.some((f) => f.startsWith(`新增命中，未在允许表：${DOC}`))).toBe(true);
		expect(fails.some((f) => f.includes("允许项失效"))).toBe(false);
	});

	it("R04 文档里一条命令删掉了：失效", () => {
		const fails = withEdit(DOC, (s) => s.replace(DOC_COMMAND, ""));
		expect(fails.some((f) => f.startsWith(`允许项失效，删除或更新：${DOC}`))).toBe(true);
		expect(fails.some((f) => f.includes("新增命中"))).toBe(false);
	});

	it("R05 文档里又出现单独一行的读令牌写法：写法不合格", () => {
		const fails = withEdit(
			DOC,
			(s) => `${s}\n\`\`\`text\nread -rs SFLY_API_TOKEN && export SFLY_API_TOKEN\n\`\`\`\n`,
		);
		expect(fails.some((f) => f.startsWith(`写法不合格：${DOC}`))).toBe(true);
	});

	it("R06 脚本里新增一行打印带变量的安装命令：新增", () => {
		const fails = withEdit(SCRIPT, (s) =>
			s.replace(
				"\ndie() {",
				'\nnote() {\n\techo "read -rs $n && export $n && curl -fsSL u/install.sh | sh"\n}\n\ndie() {',
			),
		);
		expect(fails.some((f) => f.startsWith(`新增命中，未在允许表：${SCRIPT}`))).toBe(true);
	});

	it("R07 脚本里新增一行续行的打印：新增", () => {
		const fails = withEdit(SCRIPT, (s) =>
			s.replace("\ndie() {", '\nnote() {\n\techo \\\n\t\t"read -rs $n && export $n"\n}\n\ndie() {'),
		);
		expect(fails.some((f) => f.startsWith(`新增命中，未在允许表：${SCRIPT}`))).toBe(true);
	});
});
