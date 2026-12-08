/**
 * 和 `JSON.stringify(value)` 写出同样的文字（键按 `Object.keys` 的顺序，值写不出来的键不写、数组里的项写成 null，
 * 整个值写不出来时是 undefined）。值是从 JSON 读来的，不处理 `toJSON`。
 */
export function jsonText(root: unknown): string | undefined {
	if (unwritable(root)) return undefined;
	const todo: ({ text: string } | { value: unknown })[] = [{ value: root }];
	const out: string[] = [];
	while (todo.length > 0) {
		const item = todo.pop() as { text: string } | { value: unknown };
		if ("text" in item) {
			out.push(item.text);
			continue;
		}
		const value = item.value;
		if (value === null || typeof value !== "object") {
			out.push(unwritable(value) ? "null" : (JSON.stringify(value) as string));
		} else if (Array.isArray(value)) {
			todo.push({ text: "]" });
			for (let i = value.length - 1; i >= 0; i--) {
				todo.push({ value: value[i] });
				if (i > 0) todo.push({ text: "," });
			}
			out.push("[");
		} else {
			todo.push({ text: "}" });
			const keys = Object.keys(value).filter(
				(key) => !unwritable((value as Record<string, unknown>)[key]),
			);
			for (let i = keys.length - 1; i >= 0; i--) {
				const key = keys[i] as string;
				todo.push({ value: (value as Record<string, unknown>)[key] });
				todo.push({ text: `${JSON.stringify(key)}:` });
				if (i > 0) todo.push({ text: "," });
			}
			out.push("{");
		}
	}
	return out.join("");
}

const unwritable = (value: unknown): boolean =>
	value === undefined || typeof value === "function" || typeof value === "symbol";

/** 和原来的 `show` 一样：`JSON.stringify` 写不出来的值写成 `String(value)`。 */
export const show = (value: unknown): string => jsonText(value) ?? String(value);
