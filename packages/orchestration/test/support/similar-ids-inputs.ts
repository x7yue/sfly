// 相近 ID 测试的输入：固定种子的随机数、各种形状的输入、数组形式的来源。
import type { Source } from "../../src/similar-ids.js";

/** 整数运算的固定种子随机数，返回 [0, 1) 的数。 */
export function rng(seed: number): () => number {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** 数组形式的名字来源。 */
export function sourceOf(ids: readonly string[]): Source {
	return { count: ids.length, at: (index) => ids[index] as string };
}

export const sum = (values: readonly number[]) => values.reduce((s, x) => s + x, 0);

/** 一个要找的 ID 和一组名字。 */
export type Shape = readonly [string, string[]];

/** 形状 A 到 K，规模 n。 */
export function shapes(n: number): Record<string, Shape> {
	const r = rng(99);
	const letters = "abcdefghijklmnopqrstuvwxyz";
	const rid = (len: number) => {
		let s = "";
		for (let i = 0; i < len; i++) s += letters[Math.floor(r() * 26)];
		return s;
	};
	const many = (count: number, make: (i: number) => string) =>
		Array.from({ length: Math.max(1, count) }, (_, i) => make(i));
	const base = rid(n);
	return {
		A: [base, [`${base.slice(0, n - 1)}z`]],
		B: [base, [base + rid(Math.max(1, Math.floor(n / 4)))]],
		C: [rid(40), many(Math.floor(n / 4), () => rid(40))],
		D: [rid(98), many(Math.floor(n / 8), () => rid(98))],
		E: ["abc", Array.from({ length: n }, (_, i) => `q${i % 7}`)],
		F: [base, [rid(n)]],
		G: [rid(10), many(Math.floor(n / 16), () => rid(10 + 200))],
		H: [
			`${"a".repeat(Math.floor(n / 2))}b${"a".repeat(Math.floor(n / 2))}`,
			["a".repeat(n * 2 - 1)],
		],
		I: ["abc", many(Math.floor(n / 8), (i) => `abd${"-".repeat(40)}${"-".repeat(i % 9)}`)],
		J: [
			base,
			Array.from({ length: 4 }, () =>
				base
					.split("")
					.map((c) => `${c}- _`)
					.join("")
					.slice(0, n * 3),
			),
		],
		K: ["i".repeat(20), many(Math.floor(n / 8), () => "İ".repeat(20))],
	};
}

const PIECES = [
	"a",
	"b",
	"c",
	"A",
	"B",
	"-",
	"_",
	" ",
	"\t",
	"1",
	"é",
	"İ",
	"Σ",
	"ς",
	"\u00a0",
	"\u2003",
	"\u{1f600}",
	"ab",
	"check",
	"_1",
	"entry",
	"ß",
];

/** 固定种子的随机文字生成器。 */
export function wordMaker(seed: number) {
	const next = rng(seed);
	const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)] as T;
	const word = (max: number) => {
		let s = "";
		const n = Math.floor(next() * max);
		for (let i = 0; i < n; i++) s += pick(PIECES);
		return s;
	};
	const mutate = (s: string) =>
		s.slice(0, Math.floor(next() * (s.length + 1))) +
		word(3) +
		s.slice(Math.floor(next() * (s.length + 1)));
	return { next, pick, word, mutate };
}
