// 平台排除的路径走 git 的忽略机制（`core.excludesFile` 指向平台自己的文件，#1140 第 4 轮），不再以 `:(exclude)` 路径规则传给 add：
// 路径规则点名了被忽略的路径时 `git add` 会退出 1。矩阵：每一条平台排除 × 用户的 .gitignore 三种写法 + 删掉。真实 Git。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentClient, connectAgent } from "../src/agent.js";
import { commitChanges, ensureRepository } from "../src/workspace.js";
import { FakeWorkbench } from "./support/fake-workbench.js";
import { safeGit } from "./support/git.js";

let root: string;
let workdir: string;
let bench: FakeWorkbench;
let agent: AgentClient;

beforeEach(async () => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "sfly-platform-ignore-")));
	workdir = join(root, "work");
	mkdirSync(workdir);
	bench = await FakeWorkbench.start();
	agent = connectAgent(bench.address, { log: () => {} });
});
afterEach(async () => {
	agent.close();
	await bench.close();
	rmSync(root, { recursive: true, force: true });
});

const ALICE = { name: "alice", email: "alice@sfly.invalid" };
const SID = "sessions/0a1b2c3d-0000-4000-8000-000000000001";
const write = (path: string, content: string) => {
	mkdirSync(join(workdir, path, ".."), { recursive: true });
	writeFileSync(join(workdir, path), content);
};
const tracked = () =>
	safeGit(workdir, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean);

interface Case {
	name: string;
	/** 被排除的目录（里面放一个文件）。 */
	dir: string;
	/** 里面无提交的嵌套仓库的目录（相对 `dir`，空是 `dir` 自己）。 */
	repo: string;
	shared: boolean;
	parent: string;
	self: string;
}
const CASES: Case[] = [
	{
		name: ".venv/lib/pkg",
		dir: ".venv",
		repo: "lib/pkg",
		shared: false,
		parent: ".venv/",
		self: ".venv/lib/pkg/",
	},
	{
		name: "根 .agents/skills/pkg",
		dir: ".agents/skills",
		repo: "pkg",
		shared: false,
		parent: ".agents/",
		self: ".agents/skills/",
	},
	{
		name: "a/__pycache__/pkg",
		dir: "a/__pycache__",
		repo: "pkg",
		shared: false,
		parent: "a/",
		self: "__pycache__/",
	},
	{
		name: "dist/pkg",
		dir: "dist",
		repo: "pkg",
		shared: false,
		parent: "/dist/",
		self: "dist/pkg/",
	},
	{
		name: "共用仓库 sessions/<uuid>（普通文件）",
		dir: SID,
		repo: "",
		shared: true,
		parent: "/sessions/",
		self: `/${SID}/`,
	},
	{
		name: "共用仓库 sessions/<uuid>/pkg（无提交仓库）",
		dir: SID,
		repo: "pkg",
		shared: true,
		parent: "/sessions/",
		self: `/${SID}/`,
	},
	{
		name: "共用仓库 sessions/<uuid> 自己是无提交仓库",
		dir: SID,
		repo: ".",
		shared: true,
		parent: "/sessions/",
		self: `/${SID}/`,
	},
];
const STATES = ["忽略它的父目录", "忽略它本身", "不忽略", "删掉 .gitignore"] as const;

describe.each(CASES)("平台排除：$name", (c) => {
	it.each(STATES)("用户的 .gitignore：%s", async (state) => {
		const created = await ensureRepository(agent, workdir, { shared: c.shared });
		const lines: Record<(typeof STATES)[number], string | undefined> = {
			忽略它的父目录: `${c.parent}\n`,
			忽略它本身: `${c.self}\n`,
			不忽略: "# 没有忽略规则\n",
			"删掉 .gitignore": undefined,
		};
		const text = lines[state];
		if (text === undefined) rmSync(join(workdir, ".gitignore"));
		else writeFileSync(join(workdir, ".gitignore"), text);
		const inner = c.repo === "" ? c.dir : `${c.dir}/${c.repo}`;
		write(`${c.dir}/note.txt`, "被排除的内容\n");
		if (c.repo !== "") {
			write(`${inner}/mod.py`, "1\n");
			safeGit(join(workdir, inner), "init", "-q", "-b", "main");
		}
		write("outer.txt", "o\n");
		const outcome = await commitChanges(agent, workdir, {
			message: "一轮",
			author: ALICE,
			recorded: created.recorded,
			shared: c.shared,
		});
		expect(tracked()).toContain("outer.txt");
		expect(tracked().filter((p) => p.startsWith(`${c.dir}/`) || p === c.dir)).toEqual([]);
		expect(outcome.result?.files.map((f) => f.path)).toContain("outer.txt");
	});
});

describe("全局忽略文件（XDG 的 git/ignore）", () => {
	it("实测：提交前后行为一样——平台设了 core.excludesFile，全局那份本来就不生效，改后也没有变", async () => {
		const xdg = join(root, "xdg");
		mkdirSync(join(xdg, "git"), { recursive: true });
		writeFileSync(join(xdg, "git", "ignore"), "secret.txt\n");
		const before = process.env.XDG_CONFIG_HOME;
		process.env.XDG_CONFIG_HOME = xdg;
		try {
			const created = await ensureRepository(agent, workdir);
			write("secret.txt", "全局忽略的\n");
			write("outer.txt", "o\n");
			const outcome = await commitChanges(agent, workdir, {
				message: "一轮",
				author: ALICE,
				recorded: created.recorded,
			});
			// 这条断言记录实测结果：见 PR 正文。
			expect(outcome.result?.files.map((f) => f.path).sort()).toEqual(RESULT_WITH_GLOBAL);
		} finally {
			if (before === undefined) delete process.env.XDG_CONFIG_HOME;
			else process.env.XDG_CONFIG_HOME = before;
		}
	});
});
const RESULT_WITH_GLOBAL = ["outer.txt", "secret.txt"];
