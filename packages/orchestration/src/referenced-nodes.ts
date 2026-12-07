import { findReferences } from "./reference-scan.js";
import { OUTPUT_PATH } from "./reference-syntax.js";
import { wholeReference } from "./resolve.js";

/**
 * 输入里引用到的节点：`nodes.<id>.outputs.<key>` 里的 id。遍历规则和 {@link resolveInputs} 一致：
 * 对象和数组里的字符串都扫，对象的键不扫，不合法的路径不算；输入再怪也不抛错。
 */
export function referencedNodeIds(inputs: unknown): Set<string> {
	const ids = new Set<string>();
	const note = (path: string): void => {
		const match = OUTPUT_PATH.exec(path);
		if (match !== null) ids.add(match[1] as string);
	};
	const stack: unknown[] = [inputs];
	while (stack.length > 0) {
		const value = stack.pop();
		if (typeof value === "string") {
			const whole = wholeReference(value);
			if (whole !== undefined) note(whole);
			else for (const reference of findReferences(value)) note(reference.path);
		} else if (value !== null && typeof value === "object") {
			if (Array.isArray(value)) {
				for (const item of value) stack.push(item);
			} else {
				const record = value as Record<string, unknown>;
				for (const key of Object.keys(record)) stack.push(record[key]);
			}
		}
	}
	return ids;
}
