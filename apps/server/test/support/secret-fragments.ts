// 打码测试的片段检查（#884）：secret 值切成每一段 n 个字符，在接口读出来的文字里找。
// 文字里的 UUID、时间是每次运行都不一样的随机标识，会碰巧含有 `-012`、`6789` 这样的片段：先换掉再找。

const RANDOM_IDS = [
	/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
	/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g,
];
/** 换掉随机标识用的字符：等长替换，命中处在原文里的位置不变；secret 值里不会有它。 */
const BLANK = "•";
const CONTEXT = 30;

/** `value` 里连续 `size` 个字符的每一段（去重）。 */
export function fragmentsOf(value: string, size = 4): string[] {
	const found = new Set<string>();
	for (let i = 0; i + size <= value.length; i++) found.add(value.slice(i, i + size));
	return [...found];
}

/**
 * `values` 的片段在 `text` 里的命中，随机标识（UUID、时间）不算；每条写明片段和它在原文里的前后文。
 * 空表示一个都没有。
 */
export function leakedFragments(text: string, values: readonly string[], size = 4): string[] {
	const blanked = RANDOM_IDS.reduce(
		(current, pattern) => current.replace(pattern, (id) => BLANK.repeat(id.length)),
		text,
	);
	const hits: string[] = [];
	for (const value of values) {
		for (const fragment of fragmentsOf(value, size)) {
			const at = blanked.indexOf(fragment);
			if (at < 0) continue;
			const around = text.slice(Math.max(0, at - CONTEXT), at + fragment.length + CONTEXT);
			hits.push(`${JSON.stringify(fragment)} 在 …${around}…`);
		}
	}
	return hits;
}
