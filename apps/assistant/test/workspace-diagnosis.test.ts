// 基准读不出来才退回 HEAD（#752 第 5 轮）：只有拿到「旧对象确实缺失或损坏」的肯定证据才退回和 HEAD 比；
// 诊断被信号杀掉（137）、启动不了（127）、输出和退出码不认识、读索引写不下……一律是「不知道」：抛错、这一轮不提交、
// recorded 不动，下一轮按原来的基准补记。真实 Git，经一个 git 包装脚本让某条命令按指定方式失败（没有杀任何真实进程）。
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentClient, connectAgent } from "../src/agent.js";
import { commitChanges } from "../src/workspace.js";
import { FakeWorkbench } from "./support/fake-workbench.js";
import { safeGit } from "./support/git.js";

let root: string;
let workdir: string;
let bench: FakeWorkbench;
let agent: AgentClient;
const originalPath = process.env.PATH;

beforeEach(async () => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "sfly-diagnosis-")));
	workdir = join(root, "work");
	mkdirSync(workdir);
	bench = await FakeWorkbench.start();
	agent = connectAgent(bench.address, { log: () => {} });
});
afterEach(async () => {
	process.env.PATH = originalPath;
	agent.close();
	await bench.close();
	rmSync(root, { recursive: true, force: true });
});

const ALICE = { name: "alice", email: "alice@sfly.invalid" };
const MESSAGE = "第 2 轮";
const model = (...args: string[]) =>
	safeGit(workdir, "-c", "user.name=m", "-c", "user.email=m@sfly.invalid", ...args);
const write = (path: string, content: string) => {
	mkdirSync(join(workdir, path, ".."), { recursive: true });
	writeFileSync(join(workdir, path), content);
};

/** 一条命令怎么失败：被信号杀掉（137）、启动不了（127）、输出和退出码都不认识（3）。 */
const FAILURES = {
	killed: "exit 137",
	"cannot start": "exit 127",
	unrecognized: 'echo "something nobody expects" >&2; exit 3',
} as const;

/**
 * 装一个 git 包装脚本：`limit` 时对基准用的私有索引（`.../base-index`）限制单文件写入 2048 字节；`fail` 里列出的子命令
 * （`rev-list`、`diff-tree`、`rev-parse-verify`）第一次调用按上面的方式失败。返回撤掉它的函数。
 */
function shim(options: {
	limit?: boolean;
	fail?: Record<string, keyof typeof FAILURES>;
}): () => void {
	const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	const dir = join(root, `shim-${Math.random().toString(36).slice(2)}`);
	mkdirSync(dir);
	const lines = [
		"#!/bin/sh",
		"trap '' XFSZ",
		"sub=",
		'for a in "$@"; do case "$a" in rev-list|diff-tree|rev-parse) sub=$a; break;; esac; done',
		// 找记下的提交的树：`rev-parse -q --verify <提交>^{tree}`（别的 rev-parse 不受影响）。
		'case " $* " in *" --verify "*"{tree}"*) [ "$sub" = rev-parse ] && sub=rev-parse-verify;; esac',
		'[ "$sub" = rev-parse ] && sub=',
		...(options.limit ? ['case "$GIT_INDEX_FILE" in */base-index) ulimit -f 4;; esac'] : []),
		...Object.entries(options.fail ?? {}).map(
			// 只有第一次调用失败（之后的调用照常）：退回 HEAD 的路径要再跑同样的命令，不能让它跟着失败，不然分不出是不是退回了。
			([sub, how]) =>
				`[ "$sub" = ${sub} ] && [ ! -f "$(dirname "$0")/seen-${sub}" ] && { touch "$(dirname "$0")/seen-${sub}"; ${FAILURES[how]}; }`,
		),
		`exec "${realGit}" "$@"`,
	];
	writeFileSync(join(dir, "git"), `${lines.join("\n")}\n`, { mode: 0o755 });
	process.env.PATH = `${dir}:${originalPath}`;
	return () => {
		process.env.PATH = originalPath;
	};
}

/** 旧提交 90 个文件；用户之后删光、只加一个文件并提交，工作区和 HEAD 一样：旧基准到 HEAD 是 91 条变化。 */
function ninetyVersusOne() {
	for (let i = 0; i < 90; i += 1) write(`old/f${i}.txt`, `${i}\n`);
	safeGit(workdir, "init", "-q", "-b", "main");
	model("add", "-A");
	model("commit", "-q", "-m", "旧的，90 个文件");
	const base = safeGit(workdir, "rev-parse", "HEAD").trim();
	rmSync(join(workdir, "old"), { recursive: true });
	write("unreported.txt", "还没报的\n");
	model("add", "-A");
	model("commit", "-q", "-m", "用户自己的提交");
	return { base, head: safeGit(workdir, "rev-parse", "HEAD").trim() };
}

describe("读旧基准的树写不下索引时，诊断没有给出「对象缺失或损坏」的肯定证据：不退回 HEAD", () => {
	for (const how of Object.keys(FAILURES) as (keyof typeof FAILURES)[]) {
		it(`诊断（rev-list）${how}：抛错、HEAD 不动、恢复之后下一轮补记 91 条`, async () => {
			const { base, head } = ninetyVersusOne();
			const restore = shim({ limit: true, fail: { "rev-list": how } });
			try {
				await expect(
					commitChanges(agent, workdir, { message: MESSAGE, author: ALICE, recorded: base }),
				).rejects.toThrow(/read-tree/);
				expect(safeGit(workdir, "rev-parse", "HEAD").trim()).toBe(head);
			} finally {
				restore();
			}
			const next = await commitChanges(agent, workdir, {
				message: MESSAGE,
				author: ALICE,
				recorded: base,
			});
			expect(next.result?.files).toHaveLength(91);
			expect(next.result?.note).toBeUndefined();
		});
	}
});

describe("别的退回 HEAD 的路径同样只认肯定证据", () => {
	for (const how of Object.keys(FAILURES) as (keyof typeof FAILURES)[]) {
		it(`找记下的提交的树（rev-parse --verify）${how}：抛错，不当成「没记过」退回 HEAD`, async () => {
			const { base, head } = ninetyVersusOne();
			const restore = shim({ fail: { "rev-parse-verify": how } });
			try {
				await expect(
					commitChanges(agent, workdir, { message: MESSAGE, author: ALICE, recorded: base }),
				).rejects.toThrow();
				expect(safeGit(workdir, "rev-parse", "HEAD").trim()).toBe(head);
			} finally {
				restore();
			}
			const next = await commitChanges(agent, workdir, {
				message: MESSAGE,
				author: ALICE,
				recorded: base,
			});
			expect(next.result?.files).toHaveLength(91);
			expect(next.result?.note).toBeUndefined();
		});

		it(`取差异（diff-tree）${how}：抛错，不退回 HEAD 比，不提交`, async () => {
			write("keep.txt", "keep\n");
			safeGit(workdir, "init", "-q", "-b", "main");
			model("add", "-A");
			model("commit", "-q", "-m", "旧的");
			const base = safeGit(workdir, "rev-parse", "HEAD").trim();
			write("by-user.txt", "用户提交的\n");
			model("add", "-A");
			model("commit", "-q", "-m", "用户自己的提交");
			const head = safeGit(workdir, "rev-parse", "HEAD").trim();
			write("fresh.txt", "这一轮新写的\n");
			const restore = shim({ fail: { "diff-tree": how } });
			try {
				await expect(
					commitChanges(agent, workdir, { message: MESSAGE, author: ALICE, recorded: base }),
				).rejects.toThrow();
				expect(safeGit(workdir, "rev-parse", "HEAD").trim()).toBe(head);
			} finally {
				restore();
			}
			const next = await commitChanges(agent, workdir, {
				message: MESSAGE,
				author: ALICE,
				recorded: base,
			});
			expect(next.result?.files.map((f) => f.path).sort()).toEqual(["by-user.txt", "fresh.txt"]);
			expect(next.result?.note).toBeUndefined();
		});
	}
});

// 对象临时没有读权限（真实 chmod）：Git 的失败里同时有系统层面的错误（Permission denied），哪怕还有 bad tree object 的字样，
// 也不是「对象缺失」：不退回 HEAD，抛错、HEAD 不动，权限恢复后下一轮补记 91 条。root 下 chmod 拦不住读，跳过。
describe.skipIf(process.getuid?.() === 0)("对象临时没有读权限：不当成对象缺失", () => {
	const looseObject = (id: string) => join(workdir, ".git", "objects", id.slice(0, 2), id.slice(2));
	for (const [what, pick] of [
		["旧提交本身", (base: string) => base],
		[
			"旧基准独有的子树（old/）",
			(base: string) => safeGit(workdir, "rev-parse", `${base}:old`).trim(),
		],
	] as const) {
		it(`${what}没有读权限：抛错、HEAD 不动、恢复权限后下一轮补记 91 条`, async () => {
			const { base, head } = ninetyVersusOne();
			const file = looseObject(pick(base));
			chmodSync(file, 0o000);
			try {
				await expect(
					commitChanges(agent, workdir, { message: MESSAGE, author: ALICE, recorded: base }),
				).rejects.toThrow();
				expect(safeGit(workdir, "rev-parse", "HEAD").trim()).toBe(head);
			} finally {
				chmodSync(file, 0o444);
			}
			const next = await commitChanges(agent, workdir, {
				message: MESSAGE,
				author: ALICE,
				recorded: base,
			});
			expect(next.result?.files).toHaveLength(91);
			expect(next.result?.note).toBeUndefined();
		});
	}
});
