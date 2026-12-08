import type { NodeTypeMetadata } from "@sfly/schema";
import { inputSetOfType, inputsOfType } from "./input-tables.js";

/**
 * 扩展输入类型（`sfly build` 在输入 schema 里标记）：`{"type": "string", "x-sfly-type": "<类型>"}`，
 * 可选参数（`T | None`）是 anyOf 里的一项。值是名称字符串的：「Agent」类型（`agent`，ADR 0019）、
 * 「飞书机器人」类型（`feishu_bot`，ADR 0020）；值是整个运行的状态的：「运行状态」类型（`run_state`，ADR 0031，
 * run-state-references.ts）。与 sdk/python/src/sfly/cli/scan.py 一致。
 */

type Io = NodeTypeMetadata["inputs"];

export { isInputOfType } from "./input-marker.js";

export { inputsOfType } from "./input-tables.js";

/**
 * 已解析的输入里，某个扩展类型的输入的值：每个值不为空的字符串一项（null、其他类型留给类型检查），按节点类型里参数的顺序。
 */
export function namesInInputs(
	io: Io,
	inputs: Record<string, unknown>,
	type: string,
): { input: string; name: string }[] {
	const typed = inputSetOfType(io, type);
	const found: { input: string; name: string }[] = [];
	for (const input of Object.keys(inputs)) {
		if (!typed.has(input)) continue;
		const value = inputs[input];
		if (typeof value === "string" && value !== "") found.push({ input, name: value });
	}
	if (found.length < 2) return found;
	const rank = new Map(inputsOfType(io, type).map((name, i) => [name, i]));
	return found.sort((a, b) => (rank.get(a.input) as number) - (rank.get(b.input) as number));
}
