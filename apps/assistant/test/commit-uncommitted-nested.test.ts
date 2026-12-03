// 还没有提交的嵌套仓库（#1140）在一轮里：开始前的整理和轮末的提交都不再因 `git add` 的 128 失败，外层其余文件照常提交，
// turn_end 列出它（沿用 #786 的 `nested_repos`）。真的 SessionManager、假的 pi、假的工作台、真的 git。
import { join } from "node:path";
import type { AssistantEvent } from "@sfly/schema";
import { afterEach, describe, expect, it } from "vitest";
import { log } from "./support/git.js";
import { Harness } from "./support/harness.js";

const FAKE_PI = [process.execPath, join(import.meta.dirname, "support", "fake-pi.mjs")];
let h: Harness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
});
type Platform = Extract<AssistantEvent, { type: "platform" }>;
const SESSION = { title: "建一个包", created_by: "alice" };

describe("嵌套仓库还没有提交", () => {
	it("一轮里 sfly init 式地建了没有提交的嵌套仓库、外层也有文件：外层照常提交，turn_end 列出它；下一轮只改外层，仍提交、仍列出", async () => {
		h = await Harness.start({ piArgv: FAKE_PI });
		const id = crypto.randomUUID();
		const events = () => h?.events.of(id).map((r) => r.event) ?? [];
		const platform = () => events().filter((e): e is Platform => e.type === "platform");
		const turnEnd = (turn: number) =>
			events().find((e) => e.type === "turn_end" && e.turn === turn);
		await h.prompt(id, {
			session: SESSION,
			text: "run:mkdir svc && git -C svc init -q -b main && echo 1 > svc/a.py && echo top > top.txt;;settle",
		});
		await h.turnEnd(id);
		expect(platform()).toHaveLength(1);
		expect(platform()[0]?.files.map((f) => f.path)).toEqual(["top.txt"]);
		expect(turnEnd(1)).toMatchObject({ nested_repos: ["svc"] });
		// 第二轮（它开始前的整理也不失败）：只改外层。
		await h.prompt(id, { turn: 2, session: SESSION, text: "run:echo more >> top.txt;;settle" });
		await h.turnEnd(id, 2);
		expect(platform()).toHaveLength(2);
		expect(turnEnd(2)).toMatchObject({ nested_repos: ["svc"] });
		expect(log(h.workdir).length).toBeGreaterThanOrEqual(3);
	});
});
