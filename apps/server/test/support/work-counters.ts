import { vi } from "vitest";
import { currentHold } from "../../src/util/mutex.js";

// 统计带记号的 JSON 解析次数。
export function countParses(marker: string) {
	const count = { inLock: 0, outside: 0, bytes: 0 };
	const original = JSON.parse;
	const spy = vi.spyOn(JSON, "parse").mockImplementation((text: string, reviver) => {
		if (typeof text === "string" && text.includes(marker)) {
			if (currentHold.getStore()?.open === true) count.inLock++;
			else count.outside++;
			count.bytes += text.length;
		}
		return original(text, reviver as never);
	});
	return {
		count,
		stop: () => spy.mockRestore(),
	};
}
