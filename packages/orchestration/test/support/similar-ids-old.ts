// 相近 ID 的旧写法：只作期望。

/** 两个字符串的距离（完整的行滚动写法）。 */
export function oldDistance(a: string, b: string): number {
	const row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		let previous = row[0] as number;
		row[0] = i;
		for (let j = 1; j <= b.length; j++) {
			const saved = row[j] as number;
			row[j] = Math.min(
				(row[j] as number) + 1,
				(row[j - 1] as number) + 1,
				previous + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
			previous = saved;
		}
	}
	return row[b.length] as number;
}

/** 比较时不看大小写和分隔符。 */
export const oldLoose = (id: string) => id.toLowerCase().replace(/[-_\s]/g, "");

/** 旧的相近 ID；`cap` 给定时距离阈值再取它的上界。 */
export function oldSimilar(id: string, ids: readonly string[], cap = Number.POSITIVE_INFINITY) {
	const wanted = oldLoose(id);
	const scored = [...ids].flatMap((candidate) => {
		const other = oldLoose(candidate);
		const d = oldDistance(wanted, other);
		const close = d <= Math.min(Math.max(2, Math.floor(wanted.length / 3)), cap);
		const [short, long] = wanted.length <= other.length ? [wanted, other] : [other, wanted];
		const part = short.length >= 3 && short.length * 2 >= long.length && long.includes(short);
		return close || part ? [{ candidate, d }] : [];
	});
	return scored
		.sort((a, b) => a.d - b.d || (a.candidate < b.candidate ? -1 : 1))
		.slice(0, 5)
		.map((s) => s.candidate);
}
