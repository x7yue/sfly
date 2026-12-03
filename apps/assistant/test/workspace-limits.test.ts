// 工作区的提交（#546）：助手服务经能力端口在工作台上做 git 初始化和每一轮结束时的提交。假工作台在本机真的执行命令，
// 所以这里跑的是真的 git：初始化、提交、模型布下陷阱时提交不执行它们、差异的截断和打码。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_EVENT_LIMITS } from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentClient, connectAgent } from "../src/agent.js";
import { commitChanges, ensureRepository, type WorkspaceAgent } from "../src/workspace.js";
import { FakeWorkbench } from "./support/fake-workbench.js";
import { safeGit } from "./support/git.js";

let root: string;
let workdir: string;
let bench: FakeWorkbench;
let agent: AgentClient;
/** 平台上次记下的提交（助手服务按工作区存，这里用一个变量代替）。 */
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
/** 提交一次，像助手服务那样带着平台上次记下的提交、提交之后换成新的。 */
const commit = async (
	message = MESSAGE,
	extra: { recorded?: string; diffExtraBytes?: number } = {},
) => {
	const outcome = await commitChanges(agent, workdir, {
		message,
		author: ALICE,
		recorded,
		...extra,
	});
	recorded = outcome.recorded;
	return outcome.result;
};
/** 初始化工作区，记下初次提交（助手服务做的）。 */
const initialize = async () => {
	const created = await ensureRepository(agent, workdir);
	recorded = created.recorded;
	return created;
};
const write = (path: string, content: string | Buffer) => {
	mkdirSync(join(workdir, path, ".."), { recursive: true });
	writeFileSync(join(workdir, path), content);
};
/** 当前提交里的文件（路径，排好序）。 */
const tracked = () =>
	safeGit(workdir, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean);

describe("提交时平台自己排除的目录（#752）", () => {
	beforeEach(async () => {
		write("a.txt", "one\n");
		await initialize();
	});

	it(".gitignore 删掉之后：任何一层的 .venv/、__pycache__/、dist/ 都不提交（平台自己排除，不靠 .gitignore）；名字相近的普通目录照常提交", async () => {
		rmSync(join(workdir, ".gitignore"));
		write(".venv/bin/python", "venv\n");
		write("pkg/.venv/lib/x.py", "venv\n");
		write("pkg/sub/__pycache__/m.pyc", "cache\n");
		write("__pycache__/top.pyc", "cache\n");
		write("pkg/dist/out.whl", "dist\n");
		write("dist/top.whl", "dist\n");
		write("pkg/distinct/keep.txt", "keep\n");
		write("pkg/venv/keep.txt", "keep\n");
		write("pkg/node.py", "print(1)\n");
		const result = await commit();
		expect(result?.files.map((f) => f.path)).toEqual([
			".gitignore",
			"pkg/distinct/keep.txt",
			"pkg/node.py",
			"pkg/venv/keep.txt",
		]);
		expect(tracked().filter((p) => /(^|\/)(\.venv|__pycache__|dist)\//.test(p))).toEqual([]);
	});

	it(".gitignore 里写了 !.venv/ 取消忽略也一样不提交", async () => {
		write(".gitignore", "!.venv/\n!dist/\n");
		write(".venv/bin/python", "venv\n");
		write("dist/a.whl", "dist\n");
		write("keep.txt", "keep\n");
		const result = await commit();
		expect(result?.files.map((f) => f.path)).toEqual([".gitignore", "keep.txt"]);
	});
});

describe("改动太多（#752）", () => {
	beforeEach(async () => {
		write("a.txt", "one\n");
		await initialize();
	});
	const many = (count: number, prefix = "f") => {
		for (let i = 0; i < count; i += 1) write(`bulk/${prefix}${i}.txt`, `${i}\n`);
	};

	it(`文件数超过 ${SESSION_EVENT_LIMITS.commitFiles}：这一轮不提交（分支、提交号、基准都不动），结果写明改动太多`, async () => {
		const head = safeGit(workdir, "rev-parse", "HEAD").trim();
		const before = recorded;
		many(SESSION_EVENT_LIMITS.commitFiles + 1);
		const outcome = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded,
		});
		expect(outcome.result).toBeUndefined();
		expect(outcome.tooMany).toEqual({ files: SESSION_EVENT_LIMITS.commitFiles + 1 });
		expect(outcome.recorded).toBe(before);
		expect(safeGit(workdir, "rev-parse", "HEAD").trim()).toBe(head);
	});

	it("正好等于上限：照常提交", async () => {
		many(SESSION_EVENT_LIMITS.commitFiles);
		const outcome = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded,
		});
		expect(outcome.tooMany).toBeUndefined();
		expect(outcome.result?.files).toHaveLength(SESSION_EVENT_LIMITS.commitFiles);
	});

	it("路径加起来太长（文件数不多）：同样算改动太多", async () => {
		const long = "d".repeat(200);
		const count = Math.ceil(SESSION_EVENT_LIMITS.commitFilePathBytes / 200) + 1;
		for (let i = 0; i < count; i += 1) write(`${long}/${i}-${"x".repeat(60)}.txt`, "1\n");
		const outcome = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded,
		});
		expect(outcome.result).toBeUndefined();
		expect(outcome.tooMany).toBeDefined();
	});

	it("清理之后下一轮照常提交，改动按上次记下的算（太多的那一轮的改动一并记下）", async () => {
		many(SESSION_EVENT_LIMITS.commitFiles + 5);
		write("keep.txt", "keep\n");
		const first = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded,
		});
		expect(first.tooMany).toBeDefined();
		rmSync(join(workdir, "bulk"), { recursive: true });
		const result = await commit("清理之后");
		expect(result?.files.map((f) => f.path)).toEqual(["keep.txt"]);
	});
});

describe("提交被放弃的两个时间窗口（#752）", () => {
	beforeEach(async () => {
		write("a.txt", "one\n");
		await initialize();
	});

	/** 真的执行每条命令；命令是 `update-ref` 时执行完再抛出（像期限正好在它进行中到了：分支已经动了，这一轮收不到结果）。 */
	const abandonAfterUpdateRef = (): WorkspaceAgent => ({
		readFile: (...args) => agent.readFile(...args),
		writeFile: (...args) => agent.writeFile(...args),
		run: async (argv, options) => {
			const code = await agent.run(argv, options);
			if (argv.includes("update-ref")) throw new Error("放弃");
			return code;
		},
	});

	it("update-ref 进行中被放弃：分支动了、这一轮没有结果；基准没有换，下一次提交把这些改动记下来（不会在时间线上丢掉）", async () => {
		write("b.txt", "two\n");
		await expect(
			commitChanges(abandonAfterUpdateRef(), workdir, {
				message: MESSAGE,
				author: ALICE,
				recorded,
			}),
		).rejects.toThrow("放弃");
		// 提交已经留在仓库里了。
		expect(safeGit(workdir, "show", "--name-only", "--format=", "HEAD").trim()).toBe("b.txt");
		// 基准还是原来的：下一次提交的统计里有 b.txt（接在已有的提交后面，是一个只记录的提交）。
		write("c.txt", "three\n");
		const result = await commit("下一轮");
		expect(result?.files.map((f) => f.path)).toEqual(["b.txt", "c.txt"]);
	});
});
