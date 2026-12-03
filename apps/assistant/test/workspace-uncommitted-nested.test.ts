// 嵌套的 git 仓库还没有任何提交（`sfly init` 建的包就是这样，#1140）：它没有 HEAD，暂存时记不成 gitlink，
// `git add -A` 会以 128 失败。平台把它从暂存里排除，外层其余文件照常提交，并和 #786 一样把它列进 `nested`。真实 Git。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentClient, connectAgent } from "../src/agent.js";
import { commitChanges, ensureRepository } from "../src/workspace.js";
import { stageAll } from "../src/workspace-stage.js";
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

	it("目录名里有换行（git 把它原样写进报错）：候选路径取自 git 的 NUL 分隔输出，只排除对得上报错的；同名、相似的普通目录不排除", async () => {
		const created = await ensureRepository(agent, workdir);
		const lf = "two\nlines";
		write(`${lf}/x.py`, "1\n");
		safeGit(join(workdir, lf), "init", "-q", "-b", "main");
		// 相似的普通目录（不是仓库）：名字的一部分、同名在别处。
		write("two/t.py", "2\n");
		write("lines/l.py", "3\n");
		write("sub/lines/m.py", "4\n");
		write("outer.txt", "o\n");
		const outcome = await commit(created.recorded);
		expect(outcome.nested).toEqual({ paths: [lf], more: false });
		const files = outcome.result?.files.map((f) => f.path).sort();
		expect(files).toEqual(["lines/l.py", "outer.txt", "sub/lines/m.py", "two/t.py"]);
		expect(tracked()).toContain("outer.txt");
		expect(tracked().some((p) => p.startsWith(lf))).toBe(false);
	});

	it("嵌套在没有别的文件的目录里的无提交仓库（git 的 --directory 会把它折叠掉）也认得出", async () => {
		const created = await ensureRepository(agent, workdir);
		write("a/b/x.py", "1\n");
		safeGit(join(workdir, "a", "b"), "init", "-q", "-b", "main");
		write("outer.txt", "o\n");
		const outcome = await commit(created.recorded);
		expect(outcome.nested).toEqual({ paths: ["a/b"], more: false });
		expect(outcome.result?.files.map((f) => f.path)).toEqual(["outer.txt"]);
	});
});

/** 一个大目录：文件多、路径长，`ls-files` 列出来超过候选列表的读取上限（8 MiB）。 */
const bigDir = (dir: string) => {
	const deep = join(workdir, dir, "d".repeat(120));
	mkdirSync(deep, { recursive: true });
	for (let i = 0; i < 30_000; i++) writeFileSync(join(deep, `${"f".repeat(150)}${i}`), "");
};

describe("候选只列没被忽略、没被平台排除的（大 .venv 不把嵌套仓库挤出读取上限）", () => {
	it("被 .gitignore 忽略的大 .venv + 无提交嵌套仓库 svc + outer.txt：外层提交含 outer.txt，nested 有 svc", async () => {
		const created = await ensureRepository(agent, workdir);
		bigDir(".venv");
		write("svc/a.py", "1\n");
		safeGit(join(workdir, "svc"), "init", "-q", "-b", "main");
		write("outer.txt", "o\n");
		const outcome = await commit(created.recorded);
		expect(outcome.result?.files.map((f) => f.path)).toEqual(["outer.txt"]);
		expect(outcome.nested).toEqual({ paths: ["svc"], more: false });
	}, 120_000);

	it(".gitignore 被删、.venv 没被忽略但被平台排除：候选也不含它，结果一样", async () => {
		const created = await ensureRepository(agent, workdir);
		rmSync(join(workdir, ".gitignore"));
		bigDir(".venv");
		write("svc/a.py", "1\n");
		safeGit(join(workdir, "svc"), "init", "-q", "-b", "main");
		write("outer.txt", "o\n");
		const outcome = await commit(created.recorded);
		expect(outcome.result?.files.map((f) => f.path).sort()).toEqual([".gitignore", "outer.txt"]);
		expect(outcome.nested).toEqual({ paths: ["svc"], more: false });
	}, 120_000);
});

describe("暂存和候选用同一组平台排除（#1140 第 3 轮）", () => {
	it(".gitignore 被删：被平台排除的 .venv/lib/pkg 里无提交的仓库不会让 add 退出 128；外层提交，没有该仓库及其内容", async () => {
		const created = await ensureRepository(agent, workdir);
		rmSync(join(workdir, ".gitignore"));
		write(".venv/lib/pkg/mod.py", "1\n");
		safeGit(join(workdir, ".venv", "lib", "pkg"), "init", "-q", "-b", "main");
		write("outer.txt", "o\n");
		const outcome = await commit(created.recorded);
		expect(outcome.result?.files.map((f) => f.path).sort()).toEqual([".gitignore", "outer.txt"]);
		expect(tracked()).toContain("outer.txt");
		expect(tracked().some((p) => p.startsWith(".venv"))).toBe(false);
		// 平台排除的目录不是「嵌套仓库提示」：它们压根不进暂存。
		expect(outcome.nested).toBeUndefined();
	});

	it("平台排除目录里以前已被跟踪的文件：提交出来的树里没有它们，也不算成删除（和改动之前一致）", async () => {
		write("keep.txt", "k\n");
		write(".venv/lib/old.py", "old\n");
		write("dist/old.js", "old\n");
		write("a/__pycache__/m.pyc", "old\n");
		// 旧历史里已经提交过它们（`-f` 绕过 .gitignore）。
		safeGit(workdir, "init", "-q", "-b", "main");
		safeGit(workdir, "add", "-f", "-A");
		safeGit(
			workdir,
			"-c",
			"user.name=m",
			"-c",
			"user.email=m@m.invalid",
			"commit",
			"-q",
			"-m",
			"旧",
		);
		const head = safeGit(workdir, "rev-parse", "HEAD").trim();
		write("outer.txt", "o\n");
		write(".venv/lib/old.py", "changed\n");
		const outcome = await commit(head);
		expect(outcome.result?.files.map((f) => f.path)).toEqual(["outer.txt"]);
		expect(tracked()).toEqual(["keep.txt", "outer.txt"]);
	});

	it("共用的旧仓库里，别的会话目录里以前已被跟踪的文件：同样不进树、不算删除", async () => {
		const sid = "sessions/0a1b2c3d-0000-4000-8000-000000000001";
		write("keep.txt", "k\n");
		write(`${sid}/f.py`, "old\n");
		safeGit(workdir, "init", "-q", "-b", "main");
		safeGit(workdir, "add", "-f", "-A");
		safeGit(
			workdir,
			"-c",
			"user.name=m",
			"-c",
			"user.email=m@m.invalid",
			"commit",
			"-q",
			"-m",
			"旧",
		);
		const head = safeGit(workdir, "rev-parse", "HEAD").trim();
		write("outer.txt", "o\n");
		write(`${sid}/f.py`, "changed\n");
		const outcome = await commitChanges(agent, workdir, {
			message: "一轮",
			author: ALICE,
			recorded: head,
			shared: true,
		});
		expect(outcome.result?.files.map((f) => f.path)).toEqual(["outer.txt"]);
		expect(tracked()).toEqual(["keep.txt", "outer.txt"]);
	});
});

describe("stageAll 只在退出码 128 时才排除重试", () => {
	const diagnosis =
		"error: 'svc/' does not have a commit checked out\nfatal: adding files failed\n";
	const reply = (code: number, stderr = "", stdout = "") => ({
		code,
		stderr,
		stdout: Buffer.from(stdout),
	});

	it("第一次退出 1 加同样的诊断：直接转交原错误，只调用一次，不报告跳过", async () => {
		const calls: string[][] = [];
		const run = async (args: string[]) => {
			calls.push(args);
			return calls.length === 1 ? reply(1, diagnosis) : reply(0);
		};
		let failed: number | undefined;
		await expect(
			stageAll(run, {}, (r) => {
				failed = r.code;
				throw new Error("原错误");
			}),
		).rejects.toThrow("原错误");
		expect(failed).toBe(1);
		expect(calls).toEqual([["add", "-A"]]);
	});

	it("退出 128、诊断对得上候选（NUL 分隔的列表里以 / 结尾）：排除它再试", async () => {
		const calls: string[][] = [];
		const run = async (args: string[]) => {
			calls.push(args);
			if (args[0] === "ls-files") return reply(0, "", "outer.txt\0svc/\0");
			return calls.filter((c) => c[0] === "add").length === 1 ? reply(128, diagnosis) : reply(0);
		};
		const skipped = await stageAll(run, {}, () => {
			throw new Error("不该失败");
		});
		expect(skipped).toEqual(["svc"]);
		expect(calls.at(-1)).toEqual(["add", "-A", "--", ".", ":(exclude,literal)svc"]);
	});

	it("退出 128、候选一个也对不上：照原样抛错", async () => {
		const run = async (args: string[]) =>
			args[0] === "ls-files" ? reply(0, "", "other/\0") : reply(128, diagnosis);
		await expect(
			stageAll(run, {}, () => {
				throw new Error("原错误");
			}),
		).rejects.toThrow("原错误");
	});
});
