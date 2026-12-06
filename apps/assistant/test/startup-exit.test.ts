import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Harness } from "./support/harness.js";

const SCRIPT = join(import.meta.dirname, "support", "fake-pi-start-exit.mjs");

let h: Harness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
});

/** 起一个一收到命令就退出的假 pi，返回第 1 轮的结局和事件全文。 */
async function run(script: string) {
	h = await Harness.start({ piArgv: [process.execPath, SCRIPT, script] });
	const id = crypto.randomUUID();
	expect((await h.prompt(id, { text: "你好" })).status).toBe(202);
	const end = await h.turnEnd(id, 1, 15_000);
	return { end, events: JSON.stringify(h.events.of(id)) };
}

it("U01", async () => {
	const { end, events } = await run("a");
	expect(end.outcome).toBe("failed");
	expect(end.reason).toBe("助手的工具扩展没有装全（缺：bash、write），这个会话起不来");
	expect(events).not.toContain("/srv/internal");
	expect(events).not.toContain("INJECTED");
});

it("U02", async () => {
	const { end, events } = await run("b");
	expect(end.outcome).toBe("failed");
	expect(end.reason).toBe("助手的工具扩展没能加载，这个会话起不来");
	expect(events).not.toContain("/srv/internal");
	expect(events).not.toContain("INJECTED");
});

it("U03", async () => {
	const { end, events } = await run("c");
	expect(end.outcome).toBe("failed");
	expect(end.reason).toBe("pi 在启动时就退出了（退出码 3），这个会话起不来");
	expect(events).not.toContain("/srv/internal");
	expect(events).not.toContain("INJECTED");
});

it("U04", async () => {
	h = await Harness.start({
		piArgv: [process.execPath, join(import.meta.dirname, "support", "fake-pi-reuse-die.mjs")],
	});
	const id = crypto.randomUUID();
	expect((await h.prompt(id, { text: "你好" })).status).toBe(202);
	expect((await h.turnEnd(id, 1, 15_000)).outcome).toBe("completed");
	expect((await h.prompt(id, { turn: 2, text: "再说一句" })).status).toBe(202);
	const end = await h.turnEnd(id, 2, 15_000);
	expect(end.outcome).toBe("interrupted");
	expect(end.reason).toContain("退出码 5");
	expect(end.reason).not.toContain("启动时");
});

it("U05", async () => {
	const value = "hv-synth-Jd5Lc81bF0gH3sQ7uE9";
	h = await Harness.start({ piArgv: [process.execPath, SCRIPT, "d"] });
	const id = crypto.randomUUID();
	expect((await h.prompt(id, { text: "你好", secret_env: { SYNTH_KEY: value } })).status).toBe(202);
	await h.turnEnd(id, 1, 15_000);
	const lines = h.logs.filter((line) => line.includes("pi 的标准错误开头"));
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("启动出错");
	expect(lines[0]).toContain("******");
	expect(lines[0]).not.toContain(value);
	const events = JSON.stringify(h.events.of(id));
	const transcript = join(h.dataDir, "sessions", id, "transcript.jsonl");
	const kept = `${events}\n${existsSync(transcript) ? readFileSync(transcript, "utf8") : ""}`;
	expect(kept).not.toContain("启动出错");
	expect(kept).not.toContain(value);
	expect(kept).not.toContain("/srv/internal");
});
