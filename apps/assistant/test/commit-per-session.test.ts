// 每个会话一个工作区（#1134，ADR 0035）：真的 SessionManager、假的 pi、假的工作台。两个会话各用自己的目录，pi 的工作目录、skill、
// 提交都在自己的目录里，互相看不到对方留下的文件。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantEvent } from "@sfly/schema";
import { afterEach, describe, expect, it } from "vitest";
import { safeGit } from "./support/git.js";
import { Harness } from "./support/harness.js";

const FAKE_PI = [process.execPath, join(import.meta.dirname, "support", "fake-pi.mjs")];

let h: Harness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
});
const start = async () => {
	h = await Harness.start({ piArgv: FAKE_PI });
	return h;
};

type Platform = Extract<AssistantEvent, { type: "platform" }>;
const commitsOf = (harness: Harness, id: string): Platform[] =>
	harness.events
		.of(id)
		.map((r) => r.event)
		.filter((e): e is Platform => e.type === "platform");
const SESSION = { title: "给 http_check 加超时", created_by: "alice" };

describe("每个会话一个工作区（#1134，ADR 0035）", () => {
	it("两个会话各用自己的目录：pi 的工作目录、skill、提交都在自己的目录里，各自的提交只含自己的文件，互相看不到对方留下的文件", async () => {
		const harness = await start();
		const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
		const dir = (id: string) => join(harness.workdir, "sessions", id);
		const workbench = (id: string) => ({
			name: "fake-workbench",
			address: harness.workbench.address,
			workdir: dir(id),
			ticket: "test-ticket",
		});
		await harness.prompt(a, {
			session: SESSION,
			workbench: workbench(a),
			text: "run:echo 甲的事 > mine-a.txt; ls > seen-a.txt;;settle",
		});
		expect(await harness.turnEnd(a)).toMatchObject({ outcome: "completed" });
		await harness.prompt(b, {
			session: SESSION,
			workbench: workbench(b),
			text: "run:echo 乙的事 > mine-b.txt; ls > seen-b.txt;;settle",
		});
		expect(await harness.turnEnd(b)).toMatchObject({ outcome: "completed" });

		// 各自的目录里只有自己的文件（命令的当前目录就是自己的目录，ls 看到的没有对方的）。
		expect(readFileSync(join(dir(a), "seen-a.txt"), "utf8")).not.toContain("mine-b");
		expect(readFileSync(join(dir(b), "seen-b.txt"), "utf8")).not.toContain("mine-a");
		expect(existsSync(join(dir(a), "mine-b.txt"))).toBe(false);
		expect(existsSync(join(dir(b), "mine-a.txt"))).toBe(false);
		// 各自一个仓库、各自的提交只含自己的文件；skill 放在自己的目录里。
		const files = (id: string) =>
			(commitsOf(harness, id).at(-1)?.files ?? []).map((f) => f.path).sort();
		expect(files(a)).toEqual(["mine-a.txt", "seen-a.txt"]);
		expect(files(b)).toEqual(["mine-b.txt", "seen-b.txt"]);
		expect(safeGit(dir(a), "rev-parse", "--show-toplevel").trim()).toBe(dir(a));
		expect(safeGit(dir(b), "rev-parse", "--show-toplevel").trim()).toBe(dir(b));
		expect(existsSync(join(dir(a), ".agents", "skills"))).toBe(true);
		expect(existsSync(join(dir(b), ".agents", "skills"))).toBe(true);
	});
});

describe("先放文件、再开始第一轮（#1134：评测和验收先建空会话、往它的目录里放文件、再提要求）", () => {
	it("目录里已经有的文件：第一轮开始时不被清空、不被覆盖，pi 看得到，已有的文件进了初次提交", async () => {
		const harness = await start();
		const id = crypto.randomUUID();
		const dir = join(harness.workdir, "sessions", id);
		mkdirSync(join(dir, "svc-probe"), { recursive: true });
		writeFileSync(join(dir, "svc-probe", "probe.py"), "def broken(): ...\n");
		await harness.prompt(id, {
			session: SESSION,
			workbench: {
				name: "fake-workbench",
				address: harness.workbench.address,
				workdir: dir,
				ticket: "test-ticket",
			},
			text: "run:cat svc-probe/probe.py > seen.txt;;settle",
		});
		expect(await harness.turnEnd(id)).toMatchObject({ outcome: "completed" });

		expect(readFileSync(join(dir, "svc-probe", "probe.py"), "utf8")).toBe("def broken(): ...\n");
		expect(readFileSync(join(dir, "seen.txt"), "utf8")).toBe("def broken(): ...\n");
		// 初次提交（平台不为它发事件）把已有的文件提交进仓库。
		expect(
			safeGit(dir, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean),
		).toContain("svc-probe/probe.py");
	});
});
