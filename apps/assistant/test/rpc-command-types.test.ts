import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");

/** 助手服务发给 pi 的命令类型：每处 `.request(`、`.send(` 的实参都得是带字面量 `type` 的对象。 */
const ALLOWED = ["abort", "clear_queue", "get_state", "prompt", "set_steering_mode", "steer"];

it("C01", () => {
	const types = new Set<string>();
	const odd: string[] = [];
	for (const file of readdirSync(SRC)) {
		// 传输层自己的转发不是发命令的地方。
		if (!file.endsWith(".ts") || file === "pi-process.ts") continue;
		const text = readFileSync(join(SRC, file), "utf8");
		for (const call of text.matchAll(/\.(?:request|send)\(\s*([^)]{0,60})/g)) {
			const literal = /^\{\s*type:\s*"([a-z_]+)"/.exec(call[1] ?? "");
			if (literal?.[1]) types.add(literal[1]);
			else odd.push(`${file}:${call[1]}`);
		}
	}
	expect(odd).toEqual([]);
	expect([...types].sort()).toEqual(ALLOWED);
});
