/**
 * 编辑距离（相邻两个字符颠倒算一次改动，拼写错误里最常见的一种），超过 `max` 时给 `max + 1`，不给确切值。
 * 长度差超过 `max` 的两个名字直接给 `max + 1`；其余只比较相近的部分（改动不超过 `max` 次的对齐都在其中）。
 */
export function editDistance(
	a: string,
	b: string,
	max: number,
	/** 测试用。 */
	meter?: { cells: number },
): number {
	const over = max + 1;
	if (Math.abs(a.length - b.length) > max) return over;
	const width = 2 * max + 1;
	let before = new Array<number>(width).fill(over);
	let prev = new Array<number>(width).fill(over);
	let cur = new Array<number>(width).fill(over);
	for (let j = 0; j <= Math.min(b.length, max); j++) prev[j + max] = j;
	for (let i = 1; i <= a.length; i++) {
		cur.fill(over);
		const from = Math.max(0, i - max);
		const to = Math.min(b.length, i + max);
		for (let j = from; j <= to; j++) {
			const k = j - i + max;
			if (meter) meter.cells++;
			let best = over;
			if (j === 0) {
				best = i;
			} else {
				const cost = a[i - 1] === b[j - 1] ? 0 : 1;
				best = Math.min(best, (prev[k] as number) + cost); // 替换或相同：(i-1, j-1)
				if (k > 0) best = Math.min(best, (cur[k - 1] as number) + 1); // 增：(i, j-1)
				if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
					best = Math.min(best, (before[k] as number) + 1); // 相邻颠倒：(i-2, j-2)
				}
			}
			if (k + 1 < width) best = Math.min(best, (prev[k + 1] as number) + 1); // 删：(i-1, j)
			cur[k] = Math.min(best, over);
		}
		[before, prev, cur] = [prev, cur, before];
	}
	const end = b.length - a.length + max;
	return end < 0 || end >= width ? over : Math.min(prev[end] as number, over);
}
