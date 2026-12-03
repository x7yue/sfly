// 嵌套的 git 仓库还没有任何提交（`sfly init` 建的包就是这样，#1140）：它没有 HEAD，暂存时记不成 gitlink，
// `git add -A` 会以 128 失败。平台把它从暂存里排除，外层其余文件照常提交，并和 #786 一样把它列进 `nested`。真实 Git。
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
	root = realpathSync(mkdtempSync(join(tmpdir(), "sfly-uncommitted-nested-")));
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
const write = (path: string, content: string) => {
	mkdirSync(join(workdir, path, ".."), { recursive: true });
	writeFileSync(join(workdir, path), content);
};
const tracked = () =>
	safeGit(workdir, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean);
const inner = (path: string, ...args: string[]) =>
	safeGit(join(workdir, path), "-c", "user.name=m", "-c", "user.email=m@m.invalid", ...args);
const commit = (recorded: string | undefined) =>
	commitChanges(agent, workdir, { message: "一轮", author: ALICE, recorded });

describe("还没有提交的嵌套仓库（#1140）", () => {
	it("外层的其余文件照常提交，嵌套仓库不进提交、列进 nested；之后它有了提交，下一轮记成 gitlink，不丢不重", async () => {
		write("pkg/a.py", "print(1)\n");
		const created = await ensureRepository(agent, workdir);
		// `sfly init` 建的包：包目录里 git init，一个提交也没有。
		write("svc/src/main.py", "print('svc')\n");
		safeGit(join(workdir, "svc"), "init", "-q", "-b", "main");
		write("pkg/b.py", "print(2)\n");

		const first = await commit(created.recorded);
		expect(first.result?.files.map((f) => f.path)).toEqual(["pkg/b.py"]);
		expect(tracked()).toEqual([".gitignore", "pkg/a.py", "pkg/b.py"]);
		expect(first.nested).toEqual({ paths: ["svc"], more: false });

		// 没有别的改动：这一轮不提交，但嵌套仓库还在提示里。
		const second = await commit(first.recorded);
		expect(second.result).toBeUndefined();
		expect(second.nested).toEqual({ paths: ["svc"], more: false });

		// 它有了第一个提交：下一轮按 #786 记成 gitlink（一次，之后不重复）。
		inner("svc", "add", "-A");
		inner("svc", "commit", "-q", "-m", "init");
		const third = await commit(second.recorded);
		expect(third.result?.files.map((f) => f.path)).toEqual(["svc"]);
		expect(safeGit(workdir, "ls-tree", "HEAD", "svc")).toMatch(/^160000 commit /);
		const fourth = await commit(third.recorded);
		expect(fourth.result).toBeUndefined();
		expect(fourth.nested).toEqual({ paths: ["svc"], more: false });
	});

	it("多个、嵌套在子目录里的无提交仓库一起排除；只有有提交的那个记成 gitlink", async () => {
		const created = await ensureRepository(agent, workdir);
		write("a/x.py", "1\n");
		safeGit(join(workdir, "a"), "init", "-q", "-b", "main");
		write("pkgs/b/y.py", "2\n");
		safeGit(join(workdir, "pkgs", "b"), "init", "-q", "-b", "main");
		write("c/z.py", "3\n");
		safeGit(join(workdir, "c"), "init", "-q", "-b", "main");
		inner("c", "add", "-A");
		inner("c", "commit", "-q", "-m", "init");
		write("top.py", "4\n");

		const outcome = await commit(created.recorded);
		expect(outcome.result?.files.map((f) => f.path).sort()).toEqual(["c", "top.py"]);
		expect(outcome.nested).toEqual({ paths: ["a", "pkgs/b"], more: false });
		expect(tracked()).not.toContain("a/x.py");
	});
});
