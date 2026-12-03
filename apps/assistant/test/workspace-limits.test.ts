// 工作区的提交（#546）：助手服务经能力端口在工作台上做 git 初始化和每一轮结束时的提交。假工作台在本机真的执行命令，
// 所以这里跑的是真的 git：初始化、提交、模型布下陷阱时提交不执行它们、差异的截断和打码。
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_EVENT_LIMITS } from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentClient, connectAgent } from "../src/agent.js";
import { commitChanges, ensureRepository, type WorkspaceAgent } from "../src/workspace.js";
import { FakeWorkbench } from "./support/fake-workbench.js";
import { gitEnv, safeGit } from "./support/git.js";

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

describe("旧基准里被排除的文件、同名的 gitlink、事件检查和无基准的放弃窗口（#752 第 1 轮审查）", () => {
	const model = (...args: string[]) =>
		safeGit(workdir, "-c", "user.name=m", "-c", "user.email=m@m.invalid", ...args);

	/** 仓库里所有提交对象（包括没人引用的）的数量。 */
	const commitObjects = () =>
		safeGit(workdir, "cat-file", "--batch-all-objects", "--batch-check")
			.split("\n")
			.filter((line) => line.split(" ")[1] === "commit").length;

	it("旧基准的树里有 1001 个 .venv 文件：新树去掉它们、加一个普通文件，只算这一个文件，不是 1002 条，也不算改动太多", async () => {
		// 平台以前（或模型自己）提交过 .venv：基准的树里有这些文件。
		write("pkg/node.py", "print(1)\n");
		for (let i = 0; i < SESSION_EVENT_LIMITS.commitFiles + 1; i += 1) {
			write(`pkg/.venv/lib/f${i}.py`, `${i}\n`);
		}
		safeGit(workdir, "init", "-q", "-b", "main");
		model("add", "-A", "-f");
		model("commit", "-q", "-m", "旧的提交，带着 .venv");
		recorded = safeGit(workdir, "rev-parse", "HEAD").trim();
		expect(tracked().filter((p) => p.includes(".venv/")).length).toBe(1001);
		// 这一轮：.venv 还在磁盘上（被平台排除），加一个普通文件。
		write("pkg/new.py", "print(2)\n");
		const outcome = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded,
		});
		expect(outcome.tooMany).toBeUndefined();
		expect(outcome.result?.files.map((f) => f.path)).toEqual(["pkg/new.py"]);
	});

	it("旧基准里有 .venv、这一轮什么都没改：没有改动，不提交（被排除的文件不算删除）", async () => {
		write("pkg/.venv/lib/x.py", "venv\n");
		write("keep.txt", "keep\n");
		safeGit(workdir, "init", "-q", "-b", "main");
		model("add", "-A", "-f");
		model("commit", "-q", "-m", "旧的");
		recorded = safeGit(workdir, "rev-parse", "HEAD").trim();
		const outcome = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded,
		});
		expect(outcome.result).toBeUndefined();
		expect(outcome.tooMany).toBeUndefined();
	});

	it("目录本身是嵌套仓库（gitlink）、名字正好是 dist 或 .venv：这一项被排除；别处同名的普通文件照常提交", async () => {
		write("a.txt", "one\n");
		await initialize();
		for (const name of ["pkg/dist", "pkg/.venv"]) {
			write(`${name}/x.py`, "1\n");
			safeGit(join(workdir, name), "init", "-q", "-b", "main");
			safeGit(
				join(workdir, name),
				"-c",
				"user.name=m",
				"-c",
				"user.email=m@m.invalid",
				"add",
				"-A",
			);
			safeGit(
				join(workdir, name),
				"-c",
				"user.name=m",
				"-c",
				"user.email=m@m.invalid",
				"commit",
				"-q",
				"-m",
				"i",
			);
		}
		write("other/dist", "一个普通文件，名字叫 dist\n");
		const outcome = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded,
		});
		expect(outcome.result?.files.map((f) => f.path)).toEqual(["other/dist"]);
		expect(tracked()).not.toContain("pkg/dist");
		expect(tracked()).not.toContain("pkg/.venv");
		expect(tracked()).toContain("other/dist");
	});

	it("旧基准里已经跟踪的 .venv 文件内容改了（和 HEAD、磁盘都不一样），另建一个普通文件：普通文件照常记下，不因排除旧文件报错", async () => {
		write("pkg/.venv/lib/dep.py", "v1\n");
		write("keep.txt", "keep\n");
		safeGit(workdir, "init", "-q", "-b", "main");
		model("add", "-A", "-f");
		model("commit", "-q", "-m", "旧的，带着 .venv");
		recorded = safeGit(workdir, "rev-parse", "HEAD").trim();
		// 模型把依赖文件改了、暂存了，又改了一遍：旧基准里是 v1，HEAD 里是 v2，磁盘上是 v3。
		write("pkg/.venv/lib/dep.py", "v2\n");
		model("add", "-f", "pkg/.venv/lib/dep.py");
		model("commit", "-q", "-m", "又改了依赖");
		write("pkg/.venv/lib/dep.py", "v3\n");
		write("report.txt", "report\n");
		const outcome = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded,
		});
		expect(outcome.result?.files.map((f) => f.path)).toEqual(["report.txt"]);
	});

	it("旧基准的提交和顶层树还在、某个子树对象缺失，当前 HEAD 完整：改和 HEAD 比（差异开头写明），不抛错；基准读到的提交号是 HEAD", async () => {
		write("a.txt", "one\n");
		write("sub/inner.txt", "inner\n");
		safeGit(workdir, "init", "-q", "-b", "main");
		model("add", "-A");
		model("commit", "-q", "-m", "旧的");
		// 旧基准要有一个只有它才有的子树：这个子树的对象之后被删了，而当前 HEAD 里没有它。
		write("only-old/x.txt", "x\n");
		model("add", "-A");
		model("commit", "-q", "-m", "带独有子树的旧基准");
		const oldWithUnique = safeGit(workdir, "rev-parse", "HEAD").trim();
		const unique = safeGit(workdir, "rev-parse", `${oldWithUnique}:only-old`).trim();
		safeGit(workdir, "rm", "-r", "-q", "only-old");
		model("commit", "-q", "-m", "当前 HEAD，没有那个子树");
		const current = safeGit(workdir, "rev-parse", "HEAD").trim();
		// 删掉只有旧基准的子树对象。
		rmSync(join(workdir, ".git", "objects", unique.slice(0, 2), unique.slice(2)), { force: true });
		expect(() => safeGit(workdir, "cat-file", "-e", unique)).toThrow();
		expect(safeGit(workdir, "rev-parse", `${oldWithUnique}^{tree}`).trim()).toMatch(/^[0-9a-f]+$/);
		write("c.txt", "three\n");
		const outcome = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded: oldWithUnique,
		});
		expect(outcome.result?.files.map((f) => f.path)).toEqual(["c.txt"]);
		expect(outcome.result?.note).toContain("读不出来");
		expect(outcome.result?.note).toContain(current.slice(0, 7));
	});

	it.skipIf(process.getuid?.() === 0)(
		"过滤旧基准写不下（对象目录没有写权限）：这一轮不提交、基准保持原样（不退回 HEAD）；权限恢复后下一轮补记",
		async () => {
			write("keep.txt", "keep\n");
			write("pkg/.venv/dep.py", "v1\n");
			safeGit(workdir, "init", "-q", "-b", "main");
			model("add", "-A", "-f");
			model("commit", "-q", "-m", "旧的，带着 .venv");
			const base = safeGit(workdir, "rev-parse", "HEAD").trim();
			write("unreported.txt", "还没报的\n");
			model("add", "-A");
			model("commit", "-q", "-m", "用户自己的提交");
			const head = safeGit(workdir, "rev-parse", "HEAD").trim();
			// 过滤旧树会生成的那棵树的对象号：在一个临时对象目录里算出来（真仓库里还没有它），再把它的两位前缀目录建好并设成只读。
			const objects = join(workdir, ".git", "objects");
			const scratch = join(root, "scratch-objects");
			mkdirSync(scratch);
			const probe = {
				GIT_INDEX_FILE: join(root, "probe-index"),
				GIT_OBJECT_DIRECTORY: scratch,
				GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
			};
			const gitWith = (env: Record<string, string>, ...args: string[]) =>
				execFileSync("git", ["-C", workdir, ...args], { encoding: "utf8", env: gitEnv(env) });
			gitWith(probe, "read-tree", base);
			gitWith(probe, "rm", "-r", "-f", "-q", "--cached", "--", "pkg/.venv");
			const filteredTree = gitWith(probe, "write-tree").trim();
			const locked = join(objects, filteredTree.slice(0, 2));
			mkdirSync(locked, { recursive: true });
			chmodSync(locked, 0o555);
			try {
				// 旧基准读得出来、只是写不下过滤后的树：不当作旧基准读不出来，不退回 HEAD 比；这一轮当作提交失败（抛错），分支不动。
				await expect(
					commitChanges(agent, workdir, { message: MESSAGE, author: ALICE, recorded: base }),
				).rejects.toThrow(/write-tree/);
				expect(safeGit(workdir, "rev-parse", "HEAD").trim()).toBe(head);
			} finally {
				chmodSync(locked, 0o755);
			}
			const next = await commitChanges(agent, workdir, {
				message: MESSAGE,
				author: ALICE,
				recorded: base,
			});
			expect(next.result?.files.map((f) => f.path)).toEqual(["unreported.txt"]);
			expect(next.result?.note).toBeUndefined();
		},
	);

	it("旧基准的对象都读得出来、只是私有索引写不下（旧树比 HEAD 大、单文件写入有上限）：不退回 HEAD、不推进基准，抛原错；上限去掉之后补记 91 条变化", async () => {
		for (let i = 0; i < 90; i += 1) write(`old/f${i}.txt`, `${i}\n`);
		safeGit(workdir, "init", "-q", "-b", "main");
		model("add", "-A");
		model("commit", "-q", "-m", "旧的，90 个文件");
		const base = safeGit(workdir, "rev-parse", "HEAD").trim();
		// 用户自己把它们都删了、加了一个新文件并提交：HEAD 的树只有一个文件，工作区和 HEAD 一样。
		rmSync(join(workdir, "old"), { recursive: true });
		write("unreported.txt", "还没报的\n");
		model("add", "-A");
		model("commit", "-q", "-m", "用户自己的提交");
		const head = safeGit(workdir, "rev-parse", "HEAD").trim();
		// git 的包装：只对基准用的那份私有索引（`.../base-index`）限制单个文件写入 2048 字节。旧树的索引写不下，HEAD 的写得下。
		const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
		const shim = join(root, "shim");
		mkdirSync(shim);
		writeFileSync(
			join(shim, "git"),
			`#!/bin/sh\ntrap '' XFSZ\ncase "$GIT_INDEX_FILE" in */base-index) ulimit -f 4;; esac\nexec "${realGit}" "$@"\n`,
			{ mode: 0o755 },
		);
		const path = process.env.PATH;
		process.env.PATH = `${shim}:${path}`;
		try {
			await expect(
				commitChanges(agent, workdir, { message: MESSAGE, author: ALICE, recorded: base }),
			).rejects.toThrow(/read-tree/);
			expect(safeGit(workdir, "rev-parse", "HEAD").trim()).toBe(head);
		} finally {
			process.env.PATH = path;
		}
		// 上限去掉之后下一轮：旧基准 → HEAD 的 91 条变化（90 个删除、1 个新增）补记。
		const next = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded: base,
		});
		expect(next.result?.files).toHaveLength(91);
		expect(next.result?.note).toBeUndefined();
	});

	it("改动太多时不建提交对象：仓库里没有没人引用的提交", async () => {
		write("a.txt", "one\n");
		await initialize();
		for (let i = 0; i < SESSION_EVENT_LIMITS.commitFiles + 1; i += 1)
			write(`bulk/f${i}.txt`, "x\n");
		const before = commitObjects();
		const outcome = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded,
		});
		expect(outcome.tooMany).toBeDefined();
		expect(commitObjects()).toBe(before);
	});

	it("调用方的检查不通过（打码之后的事件超限）：当作改动太多，不建提交、不动分支、不调 beforeMove", async () => {
		write("a.txt", "one\n");
		await initialize();
		write("b.txt", "two\n");
		const head = safeGit(workdir, "rev-parse", "HEAD").trim();
		const moved: string[] = [];
		const before = commitObjects();
		const outcome = await commitChanges(agent, workdir, {
			message: MESSAGE,
			author: ALICE,
			recorded,
			accept: () => false,
			beforeMove: (base) => moved.push(base),
		});
		expect(outcome.result).toBeUndefined();
		expect(outcome.tooMany).toEqual({ files: 1 });
		expect(safeGit(workdir, "rev-parse", "HEAD").trim()).toBe(head);
		expect(moved).toEqual([]);
		expect(commitObjects()).toBe(before);
	});

	it("没有有效基准（第一次接管已有的仓库）：分支动之前把实际比较用的基准（当时的 HEAD）交给调用方；放弃之后下一次用它比，看得见留下的改动", async () => {
		write("a.txt", "one\n");
		safeGit(workdir, "init", "-q", "-b", "main");
		model("add", "-A");
		model("commit", "-q", "-m", "已有的仓库");
		const head = safeGit(workdir, "rev-parse", "HEAD").trim();
		write("left.txt", "留下的改动\n");
		// 没有记过：退回和 HEAD 比；update-ref 做完之后这一轮被放弃。
		const bases: string[] = [];
		const dropped: WorkspaceAgent = {
			readFile: (...a) => agent.readFile(...a),
			writeFile: (...a) => agent.writeFile(...a),
			run: async (argv, options) => {
				const code = await agent.run(argv, options);
				if (argv.includes("update-ref")) throw new Error("放弃");
				return code;
			},
		};
		await expect(
			commitChanges(dropped, workdir, {
				message: MESSAGE,
				author: ALICE,
				recorded: undefined,
				beforeMove: (base) => bases.push(base),
			}),
		).rejects.toThrow("放弃");
		expect(bases).toEqual([head]);
		// 调用方存下了它：下一次提交用它比，看得见 left.txt（HEAD 已经前移了，和它比会是「没有改动」）。
		recorded = bases[0];
		const result = await commit("下一轮");
		expect(result?.files.map((f) => f.path)).toEqual(["left.txt"]);
	});

	it("还没有任何提交的仓库：基准是空树的对象号，放弃之后下一次用它比", async () => {
		safeGit(workdir, "init", "-q", "-b", "main");
		write("first.txt", "1\n");
		const bases: string[] = [];
		const dropped: WorkspaceAgent = {
			readFile: (...a) => agent.readFile(...a),
			writeFile: (...a) => agent.writeFile(...a),
			run: async (argv, options) => {
				const code = await agent.run(argv, options);
				if (argv.includes("update-ref")) throw new Error("放弃");
				return code;
			},
		};
		await expect(
			commitChanges(dropped, workdir, {
				message: MESSAGE,
				author: ALICE,
				beforeMove: (base) => bases.push(base),
			}),
		).rejects.toThrow("放弃");
		expect(bases).toEqual(["4b825dc642cb6eb9a060e54bf8d69288fbee4904"]);
		recorded = bases[0];
		const result = await commit("下一轮");
		expect(result?.files.map((f) => f.path)).toEqual(["first.txt"]);
	});
});
