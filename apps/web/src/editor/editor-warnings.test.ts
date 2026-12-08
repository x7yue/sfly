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
	});
});
