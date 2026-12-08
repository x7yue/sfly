import type { OrchestrationWarning } from "@sfly/orchestration";
import { afterEach, describe, expect, it, vi } from "vitest";
import { editorWarnings } from "./editor-warnings";

const WARNING = { code: "orphan_node", message: "m", node_id: "a" } as OrchestrationWarning;

describe("编辑器里的警告", () => {
	afterEach(() => vi.restoreAllMocks());

	it("照常显示检查出的警告", () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(editorWarnings(() => [WARNING])).toEqual([WARNING]);
		expect(log).not.toHaveBeenCalled();
	});

	it("警告算不出来时不显示警告，编辑器照常使用，并记一条日志", () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const failing = () => {
			throw new Error("算不出来");
		};
		expect(editorWarnings(failing)).toEqual([]);
		expect(log).toHaveBeenCalledTimes(1);
		// 日志只有一句话：不带错误对象（没有错误类型和调用栈），也不带错误的文字。
		const args = log.mock.calls[0] ?? [];
		expect(args).toEqual(["场景的警告没有算出来，编辑器里暂时不显示警告"]);
	});
});
