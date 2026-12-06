export const MAX_DISTANCE = 32;
export const TOP = 5;
export const CANDIDATE_COST = 16;
export const WORK_LIMIT = 20_000_000;
export const MAX_CANDIDATES = 20_000;
const LOWER = 0;
const LOOSE = 1;
const CELLS = 2;
const KMP = 3;
const RANK = 4;
const CAND = 5;
export const PREP = 6;
export const LIST = 7;
const OUT = -1;

export interface Meter {
	left: number;
	limit: number;
	out: boolean;
	by: number[];
	weight: number[];
	taken: number;
}
export interface Codes {
	data: Uint16Array;
	size: number;
}
export interface Source {
	count: number;
	at(index: number): string;
}
export interface Top {
	size: number;
	d: Int32Array;
	id: string[];
}

export function newMeter(limit: number): Meter {
	return {
		left: limit,
		limit,
		out: false,
		by: [0, 0, 0, 0, 0, 0, 0, 0],
		weight: [1, 1, 3, 1, 1, 1, 1, 1],
		taken: 0,
	};
}

export function spend(m: Meter, kind: number, n: number): boolean {
	const cost = n * (m.weight[kind] as number);
	if (m.left < cost) {
		m.out = true;
		return false;
	}
	m.left -= cost;
	m.by[kind] = (m.by[kind] as number) + n;
	return true;
}

function isSeparator(c: number): boolean {
	if (c === 45 || c === 95) return true;
	if (c >= 9 && c <= 13) return true;
	if (c === 32 || c === 160 || c === 5760 || c === 8232 || c === 8233) return true;
	if (c === 8239 || c === 8287 || c === 12288 || c === 65279) return true;
	return c >= 8192 && c <= 8202;
}

export function lowerCodes(text: string, m: Meter): Codes | null {
	if (!spend(m, LOWER, text.length)) return null;
	const lowered = text.toLowerCase();
	if (!spend(m, LOWER, lowered.length)) return null;
	const data = new Uint16Array(lowered.length);
	let size = 0;
	for (let i = 0; i < lowered.length; i++) {
		if (!spend(m, LOOSE, 1)) return null;
		const c = lowered.charCodeAt(i);
		if (!isSeparator(c)) {
			data[size] = c;
			size++;
		}
	}
	return { data, size };
}

export function boundedDistance(first: Codes, second: Codes, k: number, m: Meter): number {
	const a = first.size > second.size ? second : first;
	const b = first.size > second.size ? first : second;
	const n = a.size;
	const len = b.size;
	const inf = k + 1;
	const width = 2 * k + 3;
	if (!spend(m, CELLS, 2 * width)) return OUT;
	let prev = new Int32Array(width);
	let cur = new Int32Array(width);
	for (let x = 0; x < width; x++) {
		if (!spend(m, CELLS, 1)) return OUT;
		prev[x] = inf;
		cur[x] = inf;
	}
	for (let j = 0; j <= k && j <= len; j++) {
		if (!spend(m, CELLS, 1)) return OUT;
		prev[j + k + 1] = j;
	}
	for (let i = 1; i <= n; i++) {
		if (!spend(m, CELLS, 1)) return OUT;
		const lo = i - k > 1 ? i - k : 1;
		const hi = i + k < len ? i + k : len;
		cur[lo - i + k] = lo === 1 ? i : inf;
		let min = cur[lo - i + k] as number;
		for (let j = lo; j <= hi; j++) {
			if (!spend(m, CELLS, 1)) return OUT;
			const x = j - i + k + 1;
			const sub = (prev[x] as number) + (a.data[i - 1] === b.data[j - 1] ? 0 : 1);
			const del = (prev[x + 1] as number) + 1;
			const ins = (cur[x - 1] as number) + 1;
			let v = sub < del ? sub : del;
			if (ins < v) v = ins;
			if (v > inf) v = inf;
			cur[x] = v;
			if (v < min) min = v;
		}
		cur[hi - i + k + 2] = inf;
		if (min >= inf) return inf;
		const swap = prev;
		prev = cur;
		cur = swap;
	}
	const r = prev[len - n + k + 1] as number;
	return r < inf ? r : inf;
}

export function containsCodes(long: Codes, short: Codes, m: Meter): number {
	const len = short.size;
	if (!spend(m, KMP, len)) return OUT;
	const fail = new Int32Array(len);
	let k = 0;
	for (let i = 1; i < len; i++) {
		if (!spend(m, KMP, 2)) return OUT;
		while (k > 0) {
			if (!spend(m, KMP, 1)) return OUT;
			if (short.data[i] === short.data[k]) break;
			k = fail[k - 1] as number;
		}
		if (short.data[i] === short.data[k]) k++;
		fail[i] = k;
	}
	k = 0;
	for (let i = 0; i < long.size; i++) {
		if (!spend(m, KMP, 2)) return OUT;
		while (k > 0) {
			if (!spend(m, KMP, 1)) return OUT;
			if (long.data[i] === short.data[k]) break;
			k = fail[k - 1] as number;
		}
		if (long.data[i] === short.data[k]) k++;
		if (k === len) return 1;
	}
	return 0;
}

export function newTop(): Top {
	const id: string[] = [];
	for (let i = 0; i < TOP; i++) id[i] = "";
	return { size: 0, d: new Int32Array(TOP), id };
}

export function offer(top: Top, d: number, id: string, m: Meter): boolean {
	let pos = top.size;
	if (top.size === TOP) {
		if (!spend(m, RANK, 1)) return false;
		if (d > (top.d[TOP - 1] as number)) return true;
		if (d === (top.d[TOP - 1] as number)) {
			if (!spend(m, RANK, 1 + Math.min(id.length, (top.id[TOP - 1] as string).length)))
				return false;
			if (!(id < (top.id[TOP - 1] as string))) return true;
		}
		pos = TOP - 1;
	}
	while (pos > 0) {
		if (!spend(m, RANK, 1)) return false;
		const before = top.d[pos - 1] as number;
		let better = d < before;
		if (d === before) {
			if (!spend(m, RANK, 1 + Math.min(id.length, (top.id[pos - 1] as string).length)))
				return false;
			better = id < (top.id[pos - 1] as string);
		}
		if (!better) break;
		pos--;
	}
	for (let i = TOP - 1; i > pos; i--) {
		top.d[i] = top.d[i - 1] as number;
		top.id[i] = top.id[i - 1] as string;
	}
	top.d[pos] = d;
	top.id[pos] = id;
	if (top.size < TOP) top.size++;
	return true;
}

export function similarWithWork(
	id: string,
	source: Source,
	limit: number,
	shared?: Meter,
): { ids: string[]; meter: Meter } {
	const m = shared ?? newMeter(limit);
	const top = newTop();
	const wanted = lowerCodes(id, m);
	if (wanted !== null) {
		const bound = Math.min(Math.max(2, Math.floor(wanted.size / 3)), MAX_DISTANCE);
		const count = Math.min(source.count, MAX_CANDIDATES);
		for (let i = 0; i < count; i++) {
			if (!spend(m, CAND, CANDIDATE_COST)) break;
			const candidate = source.at(i);
			const other = lowerCodes(candidate, m);
			if (other === null) break;
			const gap = wanted.size > other.size ? wanted.size - other.size : other.size - wanted.size;
			const shorter = wanted.size <= other.size ? wanted : other;
			const longer = wanted.size <= other.size ? other : wanted;
			let d = gap;
			let hit = false;
			if (gap <= bound) {
				const r = boundedDistance(wanted, other, bound, m);
				if (r === OUT) break;
				d = r;
				hit = r <= bound;
			} else if (shorter.size >= 3 && shorter.size * 2 >= longer.size) {
				const r = containsCodes(longer, shorter, m);
				if (r === OUT) break;
				hit = r === 1;
			}
			if (hit && !offer(top, d, candidate, m)) break;
		}
	}
	const out: string[] = [];
	for (let i = 0; i < TOP; i++) {
		if (i < top.size) out[i] = top.id[i] as string;
	}
	return { ids: out, meter: m };
}

export function similarNodeIds(id: string, source: Source, shared?: Meter): string[] {
	return similarWithWork(id, source, WORK_LIMIT, shared).ids;
}
