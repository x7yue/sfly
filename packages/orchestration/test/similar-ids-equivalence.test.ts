import { describe, expect, it } from "vitest";
import {
	boundedDistance,
	type Codes,
	containsCodes,
	lowerCodes,
	MAX_DISTANCE,
	newMeter,
	newTop,
	offer,
	similarNodeIds,
	similarWithWork,
	type Top,
	WORK_LIMIT,
} from "../src/similar-ids.js";
import { sourceOf, wordMaker } from "./support/similar-ids-inputs.js";
import { oldDistance, oldLoose, oldSimilar } from "./support/similar-ids-old.js";

const SEED = 20261206;
const BIG = 1e9;
const similar = (id: string, ids: readonly string[]) =>
	similarNodeIds(id, sourceOf(ids), newMeter(WORK_LIMIT));
const codesOf = (text: string): Codes => lowerCodes(text, newMeter(BIG)) as Codes;
const topIds = (top: Top) => top.id.slice(0, top.size);

/** 小字母表、长度不超过 n 的全部串。 */
function allStrings(letters: string, n: number): string[] {
	const all = [""];
	for (let len = 1; len <= n; len++) {
		for (const s of all.filter((x) => x.length === len - 1)) {
			for (const c of letters) all.push(s + c);
		}
	}
	return all;
}

describe("随机输入与旧写法一致", { timeout: 60_000 }, () => {
	const { next, word, mutate } = wordMaker(SEED);

	it("E1", () => {
		let different = 0;
		for (let i = 0; i < 100_000; i++) {
			const s = word(next() < 0.9 ? 8 : 40);
			const got = codesOf(s);
			const want = oldLoose(s);
			let same = got.size === want.length;
			for (let j = 0; same && j < got.size; j++)
				if (got.data[j] !== want.charCodeAt(j)) same = false;
			if (!same) different++;
		}
		expect(different).toBe(0);
	});

	it("E2", () => {
		let counted = 0;
		let different = 0;
		for (let i = 0; i < 100_000; i++) {
			const a = word(8);
			const b = next() < 0.5 ? word(8) : mutate(a);
			const k = Math.floor(next() * 7);
			const la = oldLoose(a);
			const lb = oldLoose(b);
			if (Math.abs(la.length - lb.length) > k) continue;
			counted++;
			const got = boundedDistance(codesOf(a), codesOf(b), k, newMeter(BIG));
			if (got !== Math.min(oldDistance(la, lb), k + 1)) different++;
		}
		expect(counted).toBeGreaterThan(30_000);
		expect(different).toBe(0);
	});

	it("E3", () => {
		const all = allStrings("abc", 5);
		const coded = all.map(codesOf);
		let counted = 0;
		let different = 0;
		for (let x = 0; x < all.length; x++) {
			for (let y = 0; y < all.length; y++) {
				const a = all[x] as string;
				const b = all[y] as string;
				for (let k = 0; k <= 3; k++) {
					if (Math.abs(a.length - b.length) > k) continue;
					counted++;
					const got = boundedDistance(coded[x] as Codes, coded[y] as Codes, k, newMeter(BIG));
					if (got !== Math.min(oldDistance(a, b), k + 1)) different++;
				}
			}
		}
		expect(counted).toBe(433_012);
		expect(different).toBe(0);
	});

	it("E4", () => {
		const longBound = 3 * MAX_DISTANCE + 2;
		let longCases = 0;
		let different = 0;
		for (let i = 0; i < 4000; i++) {
			const long = next() < 0.12;
			const wanted = long
				? word(60) + "x".repeat(50 + Math.floor(next() * 120))
				: word(next() < 0.9 ? 6 : 30);
			const count = 1 + Math.floor(next() * 12);
			const ids = Array.from({ length: count }, () =>
				next() < 0.4 ? mutate(wanted) : next() < 0.2 ? wanted : word(next() < 0.8 ? 8 : 30),
			);
			if (long && next() < 0.5) {
				ids.push(wanted.slice(0, Math.floor(wanted.length * (0.5 + next() * 0.5))));
			}
			const mine = similarWithWork(wanted, sourceOf(ids), WORK_LIMIT);
			if (mine.meter.out) continue;
			const got = JSON.stringify(mine.ids);
			const capped = JSON.stringify(oldSimilar(wanted, ids, MAX_DISTANCE));
			const plain = JSON.stringify(oldSimilar(wanted, ids));
			const looseLength = oldLoose(wanted).length;
			if (looseLength > longBound) longCases++;
			if (got !== capped || (looseLength <= longBound && got !== plain)) different++;
		}
		expect(longCases).toBeGreaterThan(250);
		expect(different).toBe(0);
	});

	it("E5", () => {
		let different = 0;
		for (let i = 0; i < 100_000; i++) {
			const items: { d: number; id: string }[] = [];
			const count = Math.floor(next() * 20);
			for (let j = 0; j < count; j++) {
				const again = next() < 0.3 && items.length > 0;
				items.push({
					d: Math.floor(next() * 4),
					id: again ? (items[Math.floor(next() * items.length)]?.id as string) : word(4),
				});
			}
			const top = newTop();
			const m = newMeter(BIG);
			for (const it of items) offer(top, it.d, it.id, m);
			const want = items
				.slice()
				.sort((a, b) => a.d - b.d || (a.id < b.id ? -1 : 1))
				.slice(0, 5)
				.map((x) => x.id);
			if (JSON.stringify(topIds(top)) !== JSON.stringify(want)) different++;
		}
		expect(different).toBe(0);
	});

	it("E6", () => {
		const all = allStrings("abc", 6);
		let different = 0;
		for (const long of all) {
			const longCodes = codesOf(long);
			for (const short of all) {
				if (short.length === 0 || short.length > 5) continue;
				const got = containsCodes(longCodes, codesOf(short), newMeter(BIG));
				if (got !== (long.includes(short) ? 1 : 0)) different++;
			}
		}
		expect(different).toBe(0);
	});
});

describe("具名的边界", () => {
	it("E7", () => {
		const ids = ["abcdxyzefghi", "abcdwxyzefghi", "abcdefghiwxyz", "abxdxyzefghi", "abcdefghijkl"];
		expect(similar("abcdefghi", ids)).toEqual(["abcdefghijkl", "abcdxyzefghi", "abcdefghiwxyz"]);
		expect(similar("abcdefghi", ids)).toEqual(oldSimilar("abcdefghi", ids));
	});

	it("E8", () => {
		const ids = ["", "-", "a", "ab", "abc", "_ _"];
		expect(similar("", ids)).toEqual(["", "-", "_ _", "a", "ab"]);
		expect(similar("- _", ids)).toEqual(["", "-", "_ _", "a", "ab"]);
		expect(similar("", ids)).toEqual(oldSimilar("", ids));
	});

	it("E9", () => {
		const ids = ["xxabxx", "abab", "cab", "zabz"];
		expect(similar("ab", ids)).toEqual(["cab", "abab", "zabz"]);
		expect(similar("ab", ids)).toEqual(oldSimilar("ab", ids));
	});

	it("E10", () => {
		expect(similar("abc", ["abcxyz", "abcxyzw", "xabcx", "abcab"])).toEqual([
			"abcab",
			"xabcx",
			"abcxyz",
		]);
		expect(similar("abcxyz", ["abc", "bc", "abcd", "xyz", "xy"])).toEqual(["abc", "xyz"]);
	});

	it("E11", () => {
		const ids = ["abd", "abe", "ABD", "abf", "abg", "abh", "abi"];
		expect(similar("abc", ids)).toEqual(["ABD", "abd", "abe", "abf", "abg"]);
		expect(similar("abc", ids)).toEqual(oldSimilar("abc", ids));
	});

	it("E12", () => {
		const ids = Array.from({ length: 12 }, (_, i) => `node_${String.fromCharCode(97 + i)}`);
		const got = similar("node_z", ids);
		expect(got).toHaveLength(5);
		expect(got).toEqual(oldSimilar("node_z", ids));
		expect(got).toEqual(ids.slice(0, 5));
	});

	it("E13", () => {
		const ids = ["fetch_data", "FETCH DATA", "fetchdata", "Fetch--Data", "fetch data x", "data"];
		expect(similar("Fetch-Data", ids)).toEqual([
			"FETCH DATA",
			"Fetch--Data",
			"fetch_data",
			"fetchdata",
			"fetch data x",
		]);
		expect(similar("Fetch-Data", ids)).toEqual(oldSimilar("Fetch-Data", ids));
	});

	it("E14", () => {
		const ids = ["entry", "fetch_data", "fetch_meta", "report", "check_1", "check_2"];
		for (const id of ["Report", "fetch", "check", "fetch_dat", "x", ""]) {
			expect(similar(id, ids)).toEqual(oldSimilar(id, ids));
			expect(similar(id, ids)).toEqual(similarWithWork(id, sourceOf(ids), WORK_LIMIT).ids);
		}
	});
});
