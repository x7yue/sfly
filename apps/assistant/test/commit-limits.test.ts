import { join } from "node:path";
import { type AssistantEvent, SESSION_EVENT_LIMITS } from "@sfly/schema";
import { afterEach, describe, expect, it } from "vitest";
import { log, safeGit } from "./support/git.js";
import { Harness, type HarnessOptions } from "./support/harness.js";

const FAKE_PI = [process.execPath, join(import.meta.dirname, "support", "fake-pi.mjs")];

let h: Harness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
});
const start = async (options: HarnessOptions = {}) => {
	h = await Harness.start({ piArgv: FAKE_PI, ...options });
	return h;
};

type Platform = Extract<AssistantEvent, { type: "platform" }>;
const eventsOf = (harness: Harness, id: string) => harness.events.of(id).map((r) => r.event);
const commitsOf = (harness: Harness, id: string): Platform[] =>
	eventsOf(harness, id).filter((e): e is Platform => e.type === "platform");
const SESSION = { title: "给 http_check 加超时", created_by: "alice" };

describe("提交时平台自己排除的目录和改动太多（#752）", () => {
	it("模型删了 .gitignore：任何一层的 .venv/、__pycache__/、dist/ 照样不进提交和事件", async () => {
		const harness = await start();
		const id = crypto.randomUUID();
		await harness.prompt(id, {
			session: SESSION,
			text:
				"run:rm -f .gitignore; mkdir -p pkg/.venv/lib pkg/__pycache__ dist; echo v > pkg/.venv/lib/x.py; " +
				"echo c > pkg/__pycache__/m.pyc; echo d > dist/a.whl; echo ok > pkg/node.py;;settle",
		});
		await harness.turnEnd(id);
		const [commit] = commitsOf(harness, id);
		expect(commit?.kind === "commit" && commit.files.map((f) => f.path)).toEqual([
			".gitignore",
			"pkg/node.py",
		]);
		expect(
			safeGit(harness.workdir, "ls-tree", "-r", "--name-only", "HEAD")
				.split("\n")
				.filter((p) => /(\.venv|__pycache__|dist)\//.test(p)),
		).toEqual([]);
	});

	it("改动太多：这一轮不提交，时间线上有「改动太多，没有提交」的提示（在 turn_end 之前，没有 platform 事件）；清理之后下一轮把改动记下", async () => {
		const harness = await start();
		const id = crypto.randomUUID();
		const count = SESSION_EVENT_LIMITS.commitFiles + 1;
		await harness.prompt(id, {
			session: SESSION,
			text: `run:mkdir bulk; for i in $(seq 1 ${count}); do echo $i > bulk/f$i.txt; done; echo k > keep.txt;;settle`,
		});
		expect(await harness.turnEnd(id)).toMatchObject({ outcome: "completed" });
		const events = eventsOf(harness, id);
		expect(commitsOf(harness, id)).toEqual([]);
		const notice = events.find((e) => e.type === "notice" && e.kind === "commit_skipped");
		expect(notice).toMatchObject({ message: expect.stringContaining("改动太多，没有提交") });
		expect(events.indexOf(notice as AssistantEvent)).toBeLessThan(
			events.findIndex((e) => e.type === "turn_end"),
		);
		expect(log(harness.workdir)).toEqual(["sfly | sfly | 初始化工作区"]);
		// 第二轮清理掉大目录：这一轮的提交把留下的和这一轮的改动一起记下（按上次记下的算）。
		await harness.prompt(id, { turn: 2, session: SESSION, text: "run:rm -rf bulk;;settle" });
		await harness.turnEnd(id, 2);
		const [commit] = commitsOf(harness, id);
		expect(commit?.kind === "commit" && commit.files.map((f) => f.path)).toEqual(["keep.txt"]);
		// 第二轮不再有这条提示。
		expect(
			eventsOf(harness, id).filter((e) => e.type === "notice" && e.kind === "commit_skipped"),
		).toHaveLength(1);
	});
});
