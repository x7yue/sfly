// 独立的计数：不引用实现，按定义逐类算单位数。

const WEIGHT = [1, 1, 3, 1, 1, 1, 1, 1];
const SEPARATORS = /[-_\s]/g;
const MAX_DISTANCE = 32;
const TOP = 5;

type Spend = (kind: number, n: number) => boolean;
interface Hit {
	d: number;
	id: string;
}
export interface Counted {
	by: number[];
	hits: string[];
	total: number;
}

/** 每类单位数、命中结果、总量；给定额度不够时在同一位置停下。 */
export function oracleCounts(id: string, ids: readonly string[], quota = 1e12): Counted {
	const by = [0, 0, 0, 0, 0, 0, 0, 0];
	let left = quota;
	const spend: Spend = (kind, n) => {
		const cost = n * (WEIGHT[kind] as number);
		if (left < cost) return false;
		left -= cost;
		by[kind] = (by[kind] as number) + n;
		return true;
	};
	const text = (x: string): string | null => {
		if (!spend(0, x.length)) return null;
		const lowered = x.toLowerCase();
		if (!spend(0, lowered.length)) return null;
		for (let i = 0; i < lowered.length; i++) if (!spend(1, 1)) return null;
		return lowered.replace(SEPARATORS, "");
	};
	const wanted = text(id);
	const hits: Hit[] = [];
	if (wanted !== null) {
		const bound = Math.min(Math.max(2, Math.floor(wanted.length / 3)), MAX_DISTANCE);
		for (const candidate of ids) {
			if (!spend(5, 16)) break;
			const other = text(candidate);
			if (other === null) break;
			const gap = Math.abs(wanted.length - other.length);
			const [s, l] = wanted.length <= other.length ? [wanted, other] : [other, wanted];
			let d = gap;
			let hit = false;
			if (gap <= bound) {
				const r = bandCells(s, l, bound, spend);
				if (r === null) break;
				d = r;
				hit = r <= bound;
			} else if (s.length >= 3 && s.length * 2 >= l.length) {
				const r = kmpCount(l, s, spend);
				if (r === null) break;
				hit = r;
			}
			if (hit && !rank(hits, d, candidate, spend)) break;
		}
	}
	return { by, hits: hits.map((h) => h.id).slice(0, TOP), total: quota - left };
}

/** 受限距离：二维矩阵按定义算，逐格计数；一行的最小值到界外时在那一行停下。 */
function bandCells(a: string, b: string, k: number, spend: Spend): number | null {
	const n = a.length;
	const len = b.length;
	const inf = k + 1;
	const width = 2 * k + 3;
	if (!spend(2, 2 * width)) return null;
	for (let x = 0; x < width; x++) if (!spend(2, 1)) return null;
	for (let j = 0; j <= Math.min(k, len); j++) if (!spend(2, 1)) return null;
	const cell = Array.from({ length: n + 1 }, () => new Array<number>(len + 1).fill(inf));
	const at = (i: number, j: number) => (cell[i] as number[])[j] as number;
	for (let j = 0; j <= Math.min(k, len); j++) (cell[0] as number[])[j] = j;
	for (let i = 1; i <= n; i++) {
		if (!spend(2, 1)) return null;
		const lo = Math.max(1, i - k);
		const hi = Math.min(len, i + k);
		let min = lo === 1 ? i : inf;
		if (lo === 1) (cell[i] as number[])[0] = i;
		for (let j = lo; j <= hi; j++) {
			if (!spend(2, 1)) return null;
			const v = Math.min(
				inf,
				at(i - 1, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1),
				at(i - 1, j) + 1,
				at(i, j - 1) + 1,
			);
			(cell[i] as number[])[j] = v;
			if (v < min) min = v;
		}
		if (min >= inf) return inf;
	}
	return Math.min(at(n, len), inf);
}

/** 子串检查：失败表加扫描，逐步计数；回退的每一步也算。 */
function kmpCount(long: string, short: string, spend: Spend): boolean | null {
	const len = short.length;
	if (!spend(3, len)) return null;
	const fail = new Array<number>(len).fill(0);
	let k = 0;
	for (let i = 1; i < len; i++) {
		if (!spend(3, 2)) return null;
		for (;;) {
			if (k <= 0) break;
			if (!spend(3, 1)) return null;
			if (short[i] === short[k]) break;
			k = fail[k - 1] as number;
		}
		if (short[i] === short[k]) k++;
		fail[i] = k;
	}
	k = 0;
	for (let i = 0; i < long.length; i++) {
		if (!spend(3, 2)) return null;
		for (;;) {
			if (k <= 0) break;
			if (!spend(3, 1)) return null;
			if (long[i] === short[k]) break;
			k = fail[k - 1] as number;
		}
		if (long[i] === short[k]) k++;
		if (k === len) return true;
	}
	return false;
}

/** 前几名的插入：普通数组按定义放，比较逐次计数。 */
function rank(list: Hit[], d: number, id: string, spend: Spend): boolean {
	let pos = list.length;
	if (list.length >= TOP) {
		if (!spend(4, 1)) return false;
		const last = list[TOP - 1] as Hit;
		if (d > last.d) return true;
		if (d === last.d) {
			if (!spend(4, 1 + Math.min(id.length, last.id.length))) return false;
			if (!(id < last.id)) return true;
		}
		pos = TOP - 1;
	}
	while (pos > 0) {
		if (!spend(4, 1)) return false;
		const before = list[pos - 1] as Hit;
		let better = d < before.d;
		if (d === before.d) {
			if (!spend(4, 1 + Math.min(id.length, before.id.length))) return false;
			better = id < before.id;
		}
		if (!better) break;
		pos--;
	}
	if (list.length >= TOP) list.pop();
	list.splice(pos, 0, { d, id });
	return true;
}
