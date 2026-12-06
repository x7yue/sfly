import { describe, expect, it } from "vitest";
import {
	CANDIDATE_COST,
	MAX_CANDIDATES,
	MAX_DISTANCE,
	newMeter,
	type Source,
	similarWithWork,
	TOP,
	WORK_LIMIT,
} from "../src/similar-ids.js";
import { rng, type Shape, shapes, sourceOf, sum } from "./support/similar-ids-inputs.js";
import { oldSimilar } from "./support/similar-ids-old.js";
import { oracleCounts } from "./support/similar-ids-oracle.js";

const WEIGHT = [1, 1, 3, 1, 1, 1, 1, 1];
const QUOTA = 400_000;

const run = (id: string, ids: readonly string[] | Source, limit: number) =>
	similarWithWork(id, Array.isArray(ids) ? sourceOf(ids) : (ids as Source), limit);
const weighted = (by: readonly number[]) => sum(by.map((u, k) => u * (WEIGHT[k] as number)));
const used = (r: ReturnType<typeof run>) => r.meter.limit - r.meter.left;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** 随机小输入：字母表里有大小写、分隔符和变长的字符。 */
function smallInputs(seed: number, pieces: readonly string[], idLength: number) {
	const r = rng(seed);
	const word = (max: number) => {
		let s = "";
		const n = Math.floor(r() * max);
		for (let i = 0; i < n; i++) s += pieces[Math.floor(r() * pieces.length)];
		return s;
	};
	return { r, word, idLength };
}

describe("常数", () => {
	it("K1", () => {
		expect(MAX_DISTANCE).toBe(32);
		expect(WORK_LIMIT).toBe(20_000_000);
		expect(TOP).toBe(5);
		expect(CANDIDATE_COST).toBe(16);
		expect(MAX_CANDIDATES).toBe(20_000);
		expect(newMeter(7).weight).toEqual(WEIGHT);
		expect(newMeter(7).by).toHaveLength(WEIGHT.length);
	});
});

describe("形状", () => {
	for (const name of Object.keys(shapes(200))) {
		it(`B-${name}`, () => {
			let previous: ReturnType<typeof run> | undefined;
			for (const n of [200, 800, 3200]) {
				const [id, ids] = shapes(n)[name] as Shape;
				const res = run(id, ids, QUOTA);
				const by = res.meter.by;
				const total = weighted(by);
				const at = `${name}-${n}`;
				expect(total, `B1 ${at}`).toBeLessThanOrEqual(QUOTA);
				expect(used(res), `B1m ${at}`).toBe(total);
				const lows = [id.toLowerCase().length, ...ids.map((x) => x.toLowerCase().length)];
				const longest = Math.max(id.length, ...ids.map((x) => x.length));
				const cands = (by[5] as number) / CANDIDATE_COST;
				expect((by[0] as number) + (by[1] as number), `B2 ${at}`).toBeLessThanOrEqual(
					5 * sum(lows),
				);
				const reach = sum(ids.map((x) => Math.min(x.length * 2, id.length * 2 + 2)));
				expect(by[2], `B3 ${at}`).toBeLessThanOrEqual(
					cands * (7 * MAX_DISTANCE + 10) + (2 * MAX_DISTANCE + 2) * reach,
				);
				expect(by[3], `B4 ${at}`).toBeLessThanOrEqual(7 * sum(lows));
				expect(by[4], `B5 ${at}`).toBeLessThanOrEqual(Math.ceil(cands) * 5 * (2 + longest));
				expect((by[5] as number) % CANDIDATE_COST, `B6 ${at}`).toBe(0);
				expect(cands, `B6 ${at}`).toBeLessThanOrEqual(ids.length);
				if (name === "G") expect(by[2], `B7 ${at}`).toBe(0);
				if (name === "F") {
					const cells = 3 * (2 * MAX_DISTANCE + 3) + (MAX_DISTANCE + 1);
					const rows = 2 * (MAX_DISTANCE + 1) * (2 * MAX_DISTANCE + 2);
					expect(by[2], `B8 ${at}`).toBeLessThanOrEqual(cells + rows);
					expect(res.ids, `B8 ${at}`).toEqual([]);
				}
				if (previous) {
					if (previous.meter.out || res.meter.out) {
						expect(!previous.meter.out || used(res) <= QUOTA, `B9 ${at}`).toBe(true);
					} else {
						expect(total, `B9 ${at}`).toBeLessThanOrEqual(5 * weighted(previous.meter.by) + 64);
					}
				}
				previous = res;
			}
		});
	}

	it("B10", () => {
		const [idA, idsA] = shapes(2000).C as Shape;
		const [idB, idsB] = shapes(32000).C as Shape;
		const small = run(idA, idsA, 100_000);
		const big = run(idB, idsB, 100_000);
		expect(big.meter.out).toBe(true);
		expect(used(big)).toBeLessThanOrEqual(100_000);
		expect(used(small)).toBeLessThanOrEqual(100_000);
	});

	it("Z1", () => {
		const [idC, idsC] = shapes(100_000).C as Shape;
		const [idD, idsD] = shapes(100_000).D as Shape;
		const started = performance.now();
		run(idC, idsC, WORK_LIMIT);
		run(idD, idsD, WORK_LIMIT);
		expect(performance.now() - started).toBeLessThan(3000);
	});
});

describe("独立计数", { timeout: 60_000 }, () => {
	const pieces = ["a", "b", "c", "-", "_", " ", "A", "É", "İ", "Σ", "ab"];

	it("X1", () => {
		const { r, word } = smallInputs(5, pieces, 8);
		let bad = 0;
		let first = "";
		for (let i = 0; i < 3000; i++) {
			const id = word(8);
			const ids = Array.from({ length: Math.floor(r() * 14) }, () =>
				r() < 0.3 ? word(8) : id + word(3),
			);
			const mine = run(id, ids, WORK_LIMIT);
			const want = oracleCounts(id, ids);
			if (!same(mine.meter.by, want.by) || !same(mine.ids, want.hits)) {
				bad++;
				if (!first) first = JSON.stringify([id, ids, mine.meter.by, want.by]);
			}
		}
		expect(bad, first).toBe(0);
	});

	it("X2", () => {
		const { r, word } = smallInputs(6, pieces, 8);
		let bad = 0;
		for (let i = 0; i < 3000; i++) {
			const id = word(8);
			const ids = Array.from({ length: 1 + Math.floor(r() * 14) }, () =>
				r() < 0.3 ? word(8) : id + word(3),
			);
			const quota = Math.floor(r() * 900);
			const mine = run(id, ids, quota);
			const want = oracleCounts(id, ids, quota);
			if (!same(mine.meter.by, want.by) || !same(mine.ids, want.hits)) bad++;
		}
		expect(bad).toBe(0);
	});

	it("X3", () => {
		const { r, word } = smallInputs(7, pieces, 8);
		let bad = 0;
		for (let i = 0; i < 2000; i++) {
			const id = word(8);
			const ids = Array.from({ length: 1 + Math.floor(r() * 14) }, () =>
				r() < 0.3 ? word(8) : id + word(3),
			);
			const res = run(id, ids, Math.floor(r() * 900));
			let ok = false;
			for (let j = 0; j <= ids.length && !ok; j++) {
				ok = same(run(id, ids.slice(0, j), WORK_LIMIT).ids, res.ids);
			}
			if (!ok) bad++;
		}
		expect(bad).toBe(0);
	});

	it("X4", () => {
		const base = "abcdefghijklmnopqrstuvwxyzabcdefghijklmn";
		const ids = Array.from({ length: 12 }, (_, i) => base + "abcdefghijkl"[i]);
		const full = Array.from({ length: ids.length + 1 }, (_, j) =>
			JSON.stringify(run(base, ids.slice(0, j), WORK_LIMIT).ids),
		);
		let bad = 0;
		let firstBad = -1;
		for (let quota = 0; quota <= 60_000; quota += 3) {
			if (!full.includes(JSON.stringify(run(base, ids, quota).ids))) {
				bad++;
				if (firstBad < 0) firstBad = quota;
			}
		}
		expect(bad, `first ${firstBad}`).toBe(0);
	});
});

describe("手算", () => {
	it("H1", () => {
		expect(run("abc", ["abd"], WORK_LIMIT).meter.by).toEqual([12, 6, 36, 0, 0, 16, 0, 0]);
	});
	it("H2", () => {
		expect(run("abcab", ["x"], WORK_LIMIT).meter.by).toEqual([12, 6, 0, 0, 0, 16, 0, 0]);
	});
	it("H3", () => {
		expect(run("aaaaaaaa", ["xaaaaaaaayyyy"], WORK_LIMIT).meter.by).toEqual([
			42, 21, 0, 53, 0, 16, 0, 0,
		]);
	});
	it("H4", () => {
		expect(run("abc", ["abd", "abe", "abf"], WORK_LIMIT).meter.by).toEqual([
			24, 12, 108, 0, 10, 48, 0, 0,
		]);
	});
});

describe("额度用尽之后", () => {
	const heavy = "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz";
	const good = heavy;
	const all = [`${good}q`, "bcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzx", good];
	const sweep = () => {
		const out: { quota: number; res: ReturnType<typeof run> }[] = [];
		for (let quota = 0; quota < 800; quota += 7) out.push({ quota, res: run(heavy, all, quota) });
		return out;
	};

	it("S0", () => {
		const full = run(heavy, [good, "zzz", `${good}q`], WORK_LIMIT);
		expect(full.ids.length).toBeGreaterThanOrEqual(1);
		expect(full.meter.out).toBe(false);
	});

	it("S1", () => {
		expect(sweep).not.toThrow();
	});

	it("S2", () => {
		for (const { quota, res } of sweep()) expect(used(res), `${quota}`).toBeLessThanOrEqual(quota);
	});

	it("S3", () => {
		for (const { quota, res } of sweep()) {
			if (!res.meter.out) continue;
			const some = [0, 1, 2, 3].some((j) =>
				same(run(heavy, all.slice(0, j), WORK_LIMIT).ids, res.ids),
			);
			expect(some, `${quota} ${JSON.stringify(res.ids)}`).toBe(true);
			expect(new Set(res.ids).size, `${quota}`).toBe(res.ids.length);
			expect(
				res.ids.every((x) => all.includes(x)),
				`${quota}`,
			).toBe(true);
		}
	});

	it("S4", () => {
		expect(sweep().some(({ res }) => res.meter.out)).toBe(true);
	});

	it("S5", () => {
		const huge = "x".repeat(5000);
		const res = run("abcdefgh", [huge, "abcdefgh"], 3000);
		expect(res.meter.out).toBe(true);
		expect(res.ids).toEqual([]);
	});

	it("S6", () => {
		const huge = "x".repeat(5000);
		const res = run("abcdefgh", ["abcdefgh", huge, "abcdefgi"], 3000);
		expect(res.meter.out).toBe(true);
		expect(res.ids).toEqual(["abcdefgh"]);
	});

	it("S7", () => {
		const res = run("x".repeat(5000), ["abc"], 100);
		expect(res.meter.out).toBe(true);
		expect(res.ids).toEqual([]);
		expect(used(res)).toBeLessThanOrEqual(100);
	});

	it("S8", () => {
		for (let quota = 0; quota <= 400; quota++) {
			let pulled = 0;
			const source: Source = {
				count: 3000,
				at: (i) => {
					pulled++;
					return `abcdefgh${i % 10}`;
				},
			};
			const res = run("abcdefgh", source, quota);
			expect(pulled, `${quota}`).toBe((res.meter.by[5] as number) / CANDIDATE_COST);
			expect(res.meter.out, `${quota}`).toBe(true);
		}
	});
});

describe("与旧写法", () => {
	it("Q1", () => {
		const { r, word } = smallInputs(77, ["a", "b", "c", "-", "_", " ", "A", "é"], 7);
		let bad = 0;
		for (let i = 0; i < 4000; i++) {
			const id = word(7);
			const ids = Array.from({ length: 1 + Math.floor(r() * 9) }, () =>
				r() < 0.5 ? word(8) : id.slice(0, Math.floor(r() * id.length)) + word(3),
			);
			if (!same(run(id, ids, WORK_LIMIT).ids, oldSimilar(id, ids))) bad++;
		}
		expect(bad).toBe(0);
	});

	it("Q2", () => {
		const length = 3 * MAX_DISTANCE + 54;
		const long = "x".repeat(length);
		const farther = "x".repeat(length - 10 - MAX_DISTANCE) + "y".repeat(MAX_DISTANCE);
		expect(oldSimilar(long, [farther])).toEqual([farther]);
		expect(run(long, [farther], WORK_LIMIT).ids).toEqual([]);
	});

	it("Q2s", () => {
		const length = 3 * MAX_DISTANCE + 54;
		const sub = "x".repeat(length - MAX_DISTANCE - 1);
		expect(run("x".repeat(length), [sub], WORK_LIMIT).ids).toEqual([sub]);
	});

	it("Q3", () => {
		const ids = ["check_entry", "CHECK", "ch"];
		expect(run("check", ids, WORK_LIMIT).ids).toEqual(oldSimilar("check", ids));
	});
});
