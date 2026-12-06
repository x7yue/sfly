/** 解析运行状态里的引用：给出每一处引用的位置和路径，并判断整段文本是不是恰好一个引用。 */
export interface Work {
	startCalls: number;
	startScan: number;
	leadWs: number;
	closeCalls: number;
	closeScan: number;
	closeWs: number;
	ltCalls: number;
	ltScan: number;
	hasCalls: number;
	items: number;
	pathChars: number;
}
export interface ReferenceMatch {
	from: number;
	to: number;
	path: string;
}

export function newWork(): Work {
	return {
		startCalls: 0,
		startScan: 0,
		leadWs: 0,
		closeCalls: 0,
		closeScan: 0,
		closeWs: 0,
		ltCalls: 0,
		ltScan: 0,
		hasCalls: 0,
		items: 0,
		pathChars: 0,
	};
}

const ASCII_SPACE = new Uint8Array(128);
for (let c = 9; c <= 13; c++) ASCII_SPACE[c] = 1;
ASCII_SPACE[32] = 1;

function spaceAt(text: string, i: number): boolean {
	const code = text.charCodeAt(i);
	return code < 128 ? ASCII_SPACE[code] === 1 : text.charAt(i).trim() === "";
}
function skipSpace(text: string, from: number, to: number, w: Work): number {
	let q = from;
	while (q < to && spaceAt(text, q)) q++;
	w.leadWs += q - from;
	return q;
}
function backSpace(text: string, from: number, w: Work): number {
	let r = from;
	while (r > 0 && spaceAt(text, r - 1)) r--;
	w.closeWs += from - r;
	return r;
}
function nextTerminator(text: string, from: number, to: number, w: Work): number {
	w.ltCalls++;
	let i = from;
	while (i < to) {
		const code = text.charCodeAt(i);
		if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029) break;
		i++;
	}
	w.ltScan += i - from;
	return i < to ? i : -1;
}
function indexFrom(text: string, token: string, from: number, w: Work, close: boolean): number {
	const at = text.indexOf(token, from);
	const scanned = (at < 0 ? text.length : at) - from;
	if (close) {
		w.closeCalls++;
		w.closeScan += Math.max(0, scanned);
	} else {
		w.startCalls++;
		w.startScan += Math.max(0, scanned);
	}
	return at;
}
function hasAt(text: string, token: string, at: number, w: Work): boolean {
	w.hasCalls++;
	return text.startsWith(token, at);
}
function cut(text: string, from: number, to: number, w: Work): string {
	w.pathChars += to - from;
	return text.slice(from, to);
}

export function scanWithWork(text: string): { matches: ReferenceMatch[]; work: Work } {
	const w = newWork();
	const matches: ReferenceMatch[] = [];
	const n = text.length;
	let from = 0;
	let close = -2;
	let closeRun = 0;
	let ltAt = -2;
	for (;;) {
		const p = indexFrom(text, "${{", from, w, false);
		if (p < 0) break;
		const q = skipSpace(text, p + 3, n, w);
		if (close !== -1 && close < q) {
			close = indexFrom(text, "}}", q, w, true);
			if (close !== -1) closeRun = backSpace(text, close, w);
		}
		if (close === -1) break;
		const r = Math.max(q, closeRun);
		if (ltAt !== -1 && ltAt < q) ltAt = nextTerminator(text, q, n, w);
		if (ltAt !== -1 && ltAt < r) {
			from = p + 1;
			continue;
		}
		matches.push({ from: p, to: close + 2, path: cut(text, q, r, w) });
		w.items++;
		from = close + 2;
	}
	return { matches, work: w };
}

export function wholeWithWork(text: string): { value: string | undefined; work: Work } {
	const w = newWork();
	const n = text.length;
	if (n < 5 || !hasAt(text, "${{", 0, w) || !hasAt(text, "}}", n - 2, w))
		return { value: undefined, work: w };
	const q = skipSpace(text, 3, n - 2, w);
	const r = Math.max(q, backSpace(text, n - 2, w));
	if (nextTerminator(text, q, r, w) !== -1) return { value: undefined, work: w };
	w.items++;
	return { value: cut(text, q, r, w), work: w };
}

export function findReferences(text: string): ReferenceMatch[] {
	return scanWithWork(text).matches;
}

export function wholeReferenceText(text: string): string | undefined {
	return wholeWithWork(text).value;
}
