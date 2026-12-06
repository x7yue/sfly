import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Harness } from "./support/harness.js";

let h: Harness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
});

it("E01", async () => {
	h = await Harness.start({
		piArgv: [process.execPath, join(import.meta.dirname, "support", "fake-pi-ext-error.mjs")],
	});
	const id = crypto.randomUUID();
	expect((await h.prompt(id, { text: "你好" })).status).toBe(202);
	const end = await h.turnEnd(id, 1, 15_000);
	expect(end.outcome).toBe("completed");
	const lines = h.logs.filter((line) => line.includes("处理函数抛错"));
	expect(lines).toEqual([
		`会话 ${id}：pi 扩展的 \`message_end\` 处理函数抛错（原文不记）`,
		`会话 ${id}：pi 扩展的 \`（不明）\` 处理函数抛错（原文不记）`,
	]);
	const everything = `${h.logs.join("\n")}\n${JSON.stringify(h.events.of(id))}`;
	expect(everything).not.toContain("INJECTED");
	expect(everything).not.toContain("/srv/internal");
	expect(h.logs.filter((line) => line.includes("认不出的 pi 事件"))).toEqual([]);
	// 用户的事件：没有因为这条事件多出别的东西。
	expect(h.events.of(id).map((r) => r.event.type)).toEqual(["turn_end"]);
});
