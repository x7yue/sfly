// 开始前整理工作区时补的提交（#752 的时间窗口）：提交做成了、但这一轮已经结束，事件发不出去——基准不能换，
// 不然这些改动留在仓库里、时间线上却没有；下一轮开始前的提交按原来的基准算，把它们记进时间线。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantEvent } from "@sfly/schema";
import { afterEach, beforeEach, expect, it } from "vitest";
import { connectAgent } from "../src/agent.js";
import { realClock } from "../src/clock.js";
import { LogRedaction } from "../src/log-redaction.js";
import { RecordedCommits } from "../src/recorded-commits.js";
import { Redactor } from "../src/redact.js";
import type { Session, Turn } from "../src/session-state.js";
import { TurnWorkspace } from "../src/turn-workspace.js";
import { FakeWorkbench } from "./support/fake-workbench.js";
import { safeGit } from "./support/git.js";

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

it("补的提交做成了、这一轮已经结束（事件丢了）：基准不换，下一轮开始前把这些改动记进时间线", async () => {
	const events: AssistantEvent[] = [];
	const workspace = new TurnWorkspace({
		clock: realClock,
		stopWaitMs: 25_000,
		commitBudgetMs: 30_000,
		prepareBudgetMs: 30_000,
		recorded: new RecordedCommits(join(root, "recorded")),
		connect: (address, ticket, log) => connectAgent(address, { ticket, log }),
		log: () => {},
		logs: new LogRedaction({ modelsFile: undefined, hostEnv: {}, log: () => {} } as never),
		emit: (_session, _turn, event) => events.push(event),
	});
	mkdirSync(join(root, "recorded"));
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
