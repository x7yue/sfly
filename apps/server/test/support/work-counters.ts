import { vi } from "vitest";
import { currentHold } from "../../src/util/mutex.js";

// 统计带记号的 JSON 解析次数，以及送进解析器的文本按 UTF-8 算的字节数（合计和每次各自的）。
export function countParses(marker: string) {
	const count = { inLock: 0, outside: 0, bytes: 0, sizes: [] as number[] };
	const original = JSON.parse;
	const spy = vi.spyOn(JSON, "parse").mockImplementation((text: string, reviver) => {
		if (typeof text === "string" && text.includes(marker)) {
			if (currentHold.getStore()?.open === true) count.inLock++;
			else count.outside++;
			const size = Buffer.byteLength(text);
			count.bytes += size;
			count.sizes.push(size);
		}
		return original(text, reviver as never);
	});
	return {
		count,
		stop: () => spy.mockRestore(),
	};
}
