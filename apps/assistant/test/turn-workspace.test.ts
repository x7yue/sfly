// 开始前整理工作区时补的提交（#752 的时间窗口）：提交做成了、但这一轮已经结束，事件发不出去——基准不能换，
// 不然这些改动留在仓库里、时间线上却没有；下一轮开始前的提交按原来的基准算，把它们记进时间线。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantEvent, SESSION_EVENT_LIMITS } from "@sfly/schema";
import { afterEach, beforeEach, expect, it } from "vitest";
import { connectAgent } from "../src/agent.js";
import { realClock } from "../src/clock.js";
import { LogRedaction } from "../src/log-redaction.js";
import { RecordedCommits } from "../src/recorded-commits.js";
import { Redactor } from "../src/redact.js";
import type { Session, Turn } from "../src/session-state.js";
import { TurnWorkspace } from "../src/turn-workspace.js";
import { FakeWorkbench } from "./support/fake-workbench.js";
import { git, safeGit } from "./support/git.js";

let root: string;
let workdir: string;
let bench: FakeWorkbench;

beforeEach(async () => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "sfly-turn-workspace-")));
	workdir = join(root, "work");
	mkdirSync(workdir);
	bench = await FakeWorkbench.start();
});
afterEach(async () => {
	await bench.close();
	rmSync(root, { recursive: true, force: true });
});

const session = { id: "0a1b2c3d-0000-4000-8000-000000000000", redactor: new Redactor() } as Session;
const turnNumber = (number: number, ended: () => boolean): Turn =>
	({
		number,
		get ended() {
			return ended();
		},
		body: {
			session: { title: "t", created_by: "alice" },
			workbench: { name: "bench", address: bench.address, workdir, ticket: "" },
		},
	}) as unknown as Turn;

/** 助手服务的数据目录里存基准的地方、发出去的事件。`finalize` 默认原样，测试里换成改事件的。 */
const make = (finalize: (event: AssistantEvent) => AssistantEvent = (event) => event) => {
	const events: AssistantEvent[] = [];
	mkdirSync(join(root, "recorded"), { recursive: true });
	const recorded = new RecordedCommits(join(root, "recorded"));
	const workspace = new TurnWorkspace({
		clock: realClock,
		stopWaitMs: 25_000,
		commitBudgetMs: 30_000,
		prepareBudgetMs: 30_000,
		recorded,
		connect: (address, ticket, log) => connectAgent(address, { ticket, log }),
		log: () => {},
		logs: new LogRedaction({ modelsFile: undefined, hostEnv: {}, log: () => {} } as never),
		emit: (_session, _turn, event) => events.push(event),
		finalize: (_session, event) => finalize(event),
	});
	return { events, recorded, workspace };
};

it("补的提交做成了、这一轮已经结束（事件丢了）：基准不换，下一轮开始前把这些改动记进时间线", async () => {
	const { events, workspace } = make();
	// 第 1 轮开始：初始化工作区。
	await workspace.prepare(
		session,
		turnNumber(1, () => false),
	);
	// 上一轮被打断留下了改动。
	writeFileSync(join(workdir, "left.txt"), "left\n");
	workspace.setClean(
		turnNumber(1, () => false),
		false,
	);
	// 第 2 轮开始前补提交，提交做成时这一轮已经结束。
	await workspace.prepare(
		session,
		turnNumber(2, () => true),
	);
	expect(events).toEqual([]);
	expect(safeGit(workdir, "show", "--name-only", "--format=", "HEAD").trim()).toBe("left.txt");
	// 第 3 轮开始前：按原来的基准算，把 left.txt 记进时间线。
	await workspace.prepare(
		session,
		turnNumber(3, () => false),
	);
	expect(events).toHaveLength(1);
	expect(events[0]).toMatchObject({
		type: "platform",
		kind: "commit",
		turn: 2,
		files: [{ path: "left.txt", additions: 1, deletions: 0 }],
	});
	// 记下之后不再重复。
	await workspace.prepare(
		session,
		turnNumber(4, () => false),
	);
	expect(events).toHaveLength(1);
});

it("没有有效基准（第一次接管已有的仓库）、补的提交做成但这一轮已经结束：存下的基准是当时的 HEAD，下一轮开始前看得见这些改动", async () => {
	const { events, recorded, workspace } = make();
	git(workdir, "init", "-q", "-b", "main");
	writeFileSync(join(workdir, "a.txt"), "a\n");
	git(workdir, "add", "-A");
	git(workdir, "-c", "user.name=m", "-c", "user.email=m@m.invalid", "commit", "-q", "-m", "已有");
	const head = safeGit(workdir, "rev-parse", "HEAD").trim();
	writeFileSync(join(workdir, "left.txt"), "left\n");
	const bench1 = bench.address;
	expect(recorded.get(bench1, workdir)).toBeUndefined();
	// 第 1 轮开始前补提交（没记过：退回和 HEAD 比），做成时这一轮已经结束：事件丢了。
	await workspace.prepare(
		session,
		turnNumber(1, () => true),
	);
	expect(events).toEqual([]);
	expect(safeGit(workdir, "rev-parse", "HEAD").trim()).not.toBe(head);
	// 存下的是比较用的旧基准，不是前移之后的 HEAD。
	expect(recorded.get(bench1, workdir)).toBe(head);
	await workspace.prepare(
		session,
		turnNumber(2, () => false),
	);
	expect(events).toHaveLength(1);
	expect(events[0]).toMatchObject({
		kind: "commit",
		files: [{ path: "left.txt", additions: 1, deletions: 0 }],
	});
});

it("打码之后真正要发送的事件超限：不提交（分支不动）、返回改动太多，不是发出一个会被控制面丢掉的事件", async () => {
	// finalize 把差异撑过字节上限（像打码把很短的值换成很长的掩码）：提交前就查出来。
	const { workspace } = make((event) =>
		event.type === "platform" && event.kind === "commit"
			? { ...event, diff: "中".repeat(SESSION_EVENT_LIMITS.commitDiffBytes) }
			: event,
	);
	await workspace.prepare(
		session,
		turnNumber(1, () => false),
	);
	writeFileSync(join(workdir, "b.txt"), "b\n");
	const head = safeGit(workdir, "rev-parse", "HEAD").trim();
	const done = await workspace.commit(
		session,
		turnNumber(2, () => false),
		30_000,
	);
	expect(done?.event).toMatchObject({ type: "notice", kind: "commit_skipped" });
	expect(safeGit(workdir, "rev-parse", "HEAD").trim()).toBe(head);
});

it("没有有效基准、写基准失败（存储抛错）：分支不动，这一轮当作提交失败；存储恢复之后下一次还能记下这些改动", async () => {
	const { events, recorded, workspace } = make();
	git(workdir, "init", "-q", "-b", "main");
	writeFileSync(join(workdir, "a.txt"), "a\n");
	git(workdir, "add", "-A");
	git(workdir, "-c", "user.name=m", "-c", "user.email=m@m.invalid", "commit", "-q", "-m", "已有");
	const head = safeGit(workdir, "rev-parse", "HEAD").trim();
	writeFileSync(join(workdir, "left.txt"), "left\n");
	// 数据目录写不了：set 抛错。
	const realSet = recorded.set.bind(recorded);
	recorded.set = () => {
		throw new Error("写不了数据目录");
	};
	await workspace.prepare(
		session,
		turnNumber(1, () => true),
	);
	// 分支没有前移：基准没存下就不能动分支。
	expect(safeGit(workdir, "rev-parse", "HEAD").trim()).toBe(head);
	expect(events).toEqual([]);
	// 存储恢复：下一轮开始前的补提交照常记下 left.txt。
	recorded.set = realSet;
	await workspace.prepare(
		session,
		turnNumber(2, () => false),
	);
	expect(events).toHaveLength(1);
	expect(events[0]).toMatchObject({ files: [{ path: "left.txt" }] });
});

it("基准存下之后读回来对不上（写进去的丢了）：同样不动分支", async () => {
	const { events, recorded, workspace } = make();
	git(workdir, "init", "-q", "-b", "main");
	writeFileSync(join(workdir, "a.txt"), "a\n");
	git(workdir, "add", "-A");
	git(workdir, "-c", "user.name=m", "-c", "user.email=m@m.invalid", "commit", "-q", "-m", "已有");
	const head = safeGit(workdir, "rev-parse", "HEAD").trim();
	writeFileSync(join(workdir, "left.txt"), "left\n");
	recorded.set = () => {};
	await workspace.prepare(
		session,
		turnNumber(1, () => false),
	);
	expect(safeGit(workdir, "rev-parse", "HEAD").trim()).toBe(head);
	expect(events).toEqual([]);
});
