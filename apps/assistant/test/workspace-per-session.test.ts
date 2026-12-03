// 每个会话一个工作区（#1134，ADR 0035）里工作区提交的部分：共用的旧 `/work` 不提交下面的 `sessions/`，会话自己的目录照常提交，
// 两个会话各自的仓库互不相干。假工作台在本机真的执行命令，跑的是真的 git。
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
let recorded: string | undefined;

beforeEach(async () => {
	recorded = undefined;
	root = realpathSync(mkdtempSync(join(tmpdir(), "sfly-workspace-")));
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
const MESSAGE = "给 http_check 加超时（会话 0a1b2c3d）第 2 轮";
const write = (path: string, content: string | Buffer) => {
	mkdirSync(join(workdir, path, ".."), { recursive: true });
	writeFileSync(join(workdir, path), content);
};
const tracked = () =>
	safeGit(workdir, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean);
const initialize = async () => {
	const created = await ensureRepository(agent, workdir);
	recorded = created.recorded;
	return created;
};

describe("每个会话一个工作区（#1134，ADR 0035）", () => {
	it("共用的旧工作区（/work）：下面 sessions/<会话 ID> 是别的会话的工作区，不提交；.gitignore 里写这个形状的目录；模型把 .gitignore 删了也一样", async () => {
		write("pkg/a.py", "print(1)\n");
		const created = await ensureRepository(agent, workdir, { shared: true });
		recorded = created.recorded;
		expect(readFileSync(join(workdir, ".gitignore"), "utf8")).toMatch(/^\/sessions\/\[0-9a-f\]/m);

		// 另一个会话的工作区（它自己有仓库、有文件）出现在共用目录下。
		write("sessions/0a1b2c3d-0000-4000-8000-000000000001/svc-probe/probe.py", "别的会话的东西\n");
		write("sessions/0a1b2c3d-0000-4000-8000-000000000001/.agents/skills/s/SKILL.md", "skill\n");
		write("pkg/b.py", "print(2)\n");
		rmSync(join(workdir, ".gitignore"));
		const outcome = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded,
			shared: true,
		});
		expect(outcome.result?.files.map((f) => f.path).sort()).toEqual([".gitignore", "pkg/b.py"]);
		expect(tracked().some((path) => path.startsWith("sessions/"))).toBe(false);
	});

	it("新会话自己是 git 仓库（真的内层仓库）：共用的旧仓库不记它的 gitlink，不靠 .gitignore（模型把它删了也一样），也不进去提交", async () => {
		write("pkg/a.py", "print(1)\n");
		const created = await ensureRepository(agent, workdir, { shared: true });
		recorded = created.recorded;
		// 新会话的目录：助手服务给它 git init 并做初次提交，是真的子仓库。
		const sessionDir = join(workdir, "sessions", "0a1b2c3d-0000-4000-8000-000000000001");
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(join(sessionDir, "mine.py"), "新会话的文件\n");
		await ensureRepository(agent, sessionDir);
		expect(safeGit(sessionDir, "rev-parse", "--git-dir").trim()).toBe(".git");
		write("pkg/b.py", "print(2)\n");
		rmSync(join(workdir, ".gitignore"));
		const outcome = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded,
			shared: true,
		});
		expect(outcome.result?.files.map((f) => f.path).sort()).toEqual([".gitignore", "pkg/b.py"]);
		expect(safeGit(workdir, "ls-tree", "-r", "HEAD")).not.toContain("sessions/");
	});

	it("旧仓库里以 UUID 命名的普通文件（不是目录）：只有 gitlink 才按会话目录排除，普通文件继续跟踪、改动照常提交", async () => {
		const file = "sessions/0a1b2c3d-0000-4000-8000-000000000001";
		write(file, "用户的文件，名字碰巧像会话 ID\n");
		write("pkg/a.py", "print(1)\n");
		await ensureRepository(agent, workdir);
		expect(tracked()).toContain(file);
		const upgraded = await ensureRepository(agent, workdir, { shared: true });
		write(file, "改过了\n");
		write("sessions/other.txt", "新文件\n");
		const outcome = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded: upgraded.recorded ?? safeGit(workdir, "rev-parse", "HEAD").trim(),
			shared: true,
		});
		expect(outcome.result?.files.map((f) => f.path).sort()).toEqual([file, "sessions/other.txt"]);
		expect(tracked()).toContain(file);
	});

	it("升级前已有的 sessions/ 下的用户文件（旧仓库里已经提交）：只排除会话的目录（UUID 名），原有的文件继续跟踪、改动照常提交", async () => {
		// 升级前：没有「共用」这回事，sessions/notes.txt 是用户自己的文件，已经提交。
		write("sessions/notes.txt", "用户的笔记\n");
		write("pkg/a.py", "print(1)\n");
		const before = await ensureRepository(agent, workdir);
		expect(tracked()).toContain("sessions/notes.txt");
		// 升级之后：对原会话（共用的 /work）第一次说话；旁边有了新会话的目录。
		const upgraded = await ensureRepository(agent, workdir, { shared: true });
		const sessionDir = "sessions/0c9d6b0a-2f4e-4a53-9e6b-7d1f3a5c8e22";
		write(`${sessionDir}/svc/probe.py`, "新会话的东西\n");
		write("pkg/b.py", "print(2)\n");
		const first = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded: upgraded.recorded ?? before.recorded,
			shared: true,
		});
		expect(first.result?.files.map((f) => f.path)).toEqual(["pkg/b.py"]);
		expect(tracked()).toContain("sessions/notes.txt");
		expect(tracked().some((path) => path.startsWith(sessionDir))).toBe(false);
		// 之后改这个文件：照常提交，不是「不再跟踪」。
		write("sessions/notes.txt", "用户的笔记（改过）\n");
		const second = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded: first.recorded,
			shared: true,
		});
		expect(second.result?.files.map((f) => f.path)).toEqual(["sessions/notes.txt"]);
	});

	it("会话自己的工作区：里面的 sessions/ 目录是用户自己的，照常提交；.gitignore 里没有 /sessions/", async () => {
		write("sessions/mine.py", "我自己的目录\n");
		const created = await initialize();
		expect(readFileSync(join(workdir, ".gitignore"), "utf8").split("\n")).not.toContain(
			"/sessions/",
		);
		expect(tracked()).toContain("sessions/mine.py");
		expect(created.created).toBe(true);
	});

	it("两个会话各自的工作区（同一个共用目录下的两个子目录）：各自的仓库、各自的提交只含自己的文件，互相不出现在对方的记录里", async () => {
		const root1 = join(workdir, "sessions", "s1");
		const root2 = join(workdir, "sessions", "s2");
		mkdirSync(root1, { recursive: true });
		mkdirSync(root2, { recursive: true });
		writeFileSync(join(root1, "mine.py"), "s1\n");
		writeFileSync(join(root2, "svc-probe-broken.py"), "s2 有缺陷的版本\n");
		const first = await ensureRepository(agent, root1);
		const second = await ensureRepository(agent, root2);
		// 不往上找：s1 的仓库是它自己的，不是 workdir 里的别的仓库。
		expect(safeGit(root1, "rev-parse", "--show-toplevel").trim()).toBe(root1);
		expect(safeGit(root2, "rev-parse", "--show-toplevel").trim()).toBe(root2);
		writeFileSync(join(root1, "more.py"), "s1 又改了\n");
		const outcome = await commitChanges(agent, root1, {
			message: MESSAGE,
			author: ALICE,
			recorded: first.recorded,
		});
		expect(outcome.result?.files.map((f) => f.path)).toEqual(["more.py"]);
		const seen = safeGit(root1, "ls-tree", "-r", "--name-only", "HEAD").split("\n");
		expect(seen).toContain("mine.py");
		expect(seen.join("\n")).not.toContain("svc-probe-broken");
		expect(
			safeGit(root2, "ls-tree", "-r", "--name-only", "HEAD").split("\n").join("\n"),
		).not.toContain("mine.py");
		expect(second.created).toBe(true);
	});
});
