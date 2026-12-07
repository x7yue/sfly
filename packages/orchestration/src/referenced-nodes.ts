import { omittedInJson } from "@sfly/schema";
import { findReferences } from "./reference-scan.js";
import { OUTPUT_PATH } from "./reference-syntax.js";
import { INPUT_TEMPLATE_MAX_CHARS, wholeReference } from "./resolve.js";

/** 输入里引用到的输出。 */
export interface ReferencedOutputKeys {
	/** 节点 ID → 输出键 → 引用次数。 */
	readonly nodes: Map<string, Map<string, number>>;
	/** 输入超过上限。 */
	readonly over: "template" | undefined;
}

/**
 * 输入里引用到的输出（`nodes.<id>.outputs.<key>` 里的 `<id>` 和 `<key>`）。
 */
export function referencedOutputKeys(
	inputs: unknown,
	templateLimit = INPUT_TEMPLATE_MAX_CHARS,
): ReferencedOutputKeys {
	const nodes = new Map<string, Map<string, number>>();
	const note = (path: string): void => {
		const match = OUTPUT_PATH.exec(path);
		if (match === null) return;
		const [, node, key] = match as unknown as [string, string, string];
		let keys = nodes.get(node);
		if (keys === undefined) {
			keys = new Map();
			nodes.set(node, keys);
		}
		keys.set(key, (keys.get(key) ?? 0) + 1);
	};
	let chars = 0;
	const fits = (length: number): boolean => {
		if (length > templateLimit - chars) return false;
		chars += length;
		return true;
	};
	let over = false;
	const stack: unknown[] = [inputs];
	while (stack.length > 0) {
		const value = stack.pop();
		if (typeof value === "string") {
			if (!fits(value.length)) {
				over = true;
				break;
			}
			const whole = wholeReference(value);
			if (whole !== undefined) note(whole);
			else for (const reference of findReferences(value)) note(reference.path);
		} else if (Array.isArray(value)) {
			for (let i = value.length - 1; i >= 0; i--) stack.push(value[i]);
		} else if (value !== null && typeof value === "object") {
			const record = value as Record<string, unknown>;
			const keys = Object.keys(record).filter((key) => !omittedInJson(record[key]));
			if (!keys.every((key) => fits(key.length))) {
				over = true;
				break;
			}
			for (let i = keys.length - 1; i >= 0; i--) stack.push(record[keys[i] as string]);
		}
	}
	return { nodes, over: over ? "template" : undefined };
}

/** 输入里引用到的节点 ID。 */
export function referencedNodeIds(
	inputs: unknown,
	templateLimit = INPUT_TEMPLATE_MAX_CHARS,
): Set<string> {
	return new Set(referencedOutputKeys(inputs, templateLimit).nodes.keys());
}
