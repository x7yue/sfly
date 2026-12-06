import { describe, expect, it } from "vitest";
import {
	collectPackageNames,
	listedNames,
	MAX_LISTED,
	MAX_LISTED_CHARS,
	MAX_VERSIONS,
	prepareNames,
	sourceOf,
	takeVersions,
	VERSION_FETCH_CHARS,
	VERSION_MAX_CHARS,
} from "../src/candidates.js";
import {
	CANDIDATE_COST,
	LIST,
	MAX_CANDIDATES,
	newMeter,
	PREP,
	similarNodeIds,
	similarWithWork,
	WORK_LIMIT,
} from "../src/similar-ids.js";
import {
	KIND_NAME,
	methodNames,
	newer,
	probeArray,
	rng,
	spyOnArrays,
	WHOLE_ARRAY_METHODS,
	weighted,
} from "./support/similar-names-probes.js";

// 名字来源、包名与版本的收集、报错里的名字列表（编号 P0–P6）。

const N = 2_000_000;
const sum = (items: readonly string[]) => items.reduce((a, s) => a + s.length, 0);
const toSource = (names: readonly string[]) => ({
	count: names.length,
	at: (i: number) => names[i] as string,
});

describe("P0", () => {
	it("P0", () => {
		expect([
			MAX_CANDIDATES,
			MAX_LISTED,
			MAX_LISTED_CHARS,
			MAX_VERSIONS,
			VERSION_MAX_CHARS,
			VERSION_FETCH_CHARS,
		]).toEqual([20_000, 30, 2048, 200, 128, 129]);
	});
});

describe("P1", () => {
	const shapes = [
		{ kind: "doc", key: "id" },
		{ kind: "type", key: "name" },
	];
	for (const { kind, key } of shapes) {
		const pick = (x: Record<string, string>) => x[key] as string;
		it(`P1-${kind}`, () => {
			const { arr, stats } = probeArray(N, (i) => ({ [key]: `node_${i % 1000}_${i}` }));
			similarWithWork("node_5_5", sourceOf(arr, pick), WORK_LIMIT);
			expect(stats.reads).toBeLessThanOrEqual(MAX_CANDIDATES);
			expect(methodNames(stats)).toBe("");
		});
		it(`P1c-${kind}`, () => {
			const { arr } = probeArray(N, (i) => ({ [key]: `node_${i % 1000}_${i}` }));
			const res = similarWithWork("node_5_5", sourceOf(arr, pick), WORK_LIMIT);
			expect(res.meter.by[KIND_NAME] as number).toBeLessThanOrEqual(
				MAX_CANDIDATES * CANDIDATE_COST,
			);
			expect(res.meter.limit - res.meter.left).toBeLessThanOrEqual(WORK_LIMIT);
			expect(res.ids.length).toBeGreaterThan(0);
		});
		it(`P1l-${kind}`, () => {
			const probe = probeArray(N, (i) => ({ [key]: `n${i}` }));
			const listed = listedNames(probe.arr, pick, newMeter(WORK_LIMIT)).texts;
			expect(probe.stats.reads).toBe(MAX_LISTED);
			expect(listed.length).toBe(MAX_LISTED);
			expect(methodNames(probe.stats)).toBe("");
		});
		it(`P1f-${kind}`, () => {
			const few = probeArray(7, (i) => ({ [key]: `n${i}` }));
			expect(listedNames(few.arr, pick, newMeter(WORK_LIMIT)).texts.length).toBe(7);
			expect(few.stats.reads).toBe(7);
		});
	}

	const make = (at: number) => ({
		count: MAX_CANDIDATES + 50,
		at: (i: number) => (i === at ? "check_entry" : `zz${i}`),
	});
	it("P1b", () => {
		expect(similarWithWork("check_entry", make(MAX_CANDIDATES - 1), WORK_LIMIT).ids[0]).toBe(
			"check_entry",
		);
	});
	it("P1b2", () => {
		expect(similarWithWork("check_entry", make(MAX_CANDIDATES + 10), WORK_LIMIT).ids.length).toBe(
			0,
		);
	});
});

describe("P2", () => {
	it("P2a", () => {
		const published = Array.from({ length: MAX_CANDIDATES + 1 }, (_, i) => `pkg_${i}`);
		const agents = probeArray(N, () => ({ online: true, dev: [] }));
		const prep = newMeter(WORK_LIMIT);
		const out = collectPackageNames(published, agents.arr, prep);
		expect(out.length).toBeLessThanOrEqual(MAX_CANDIDATES);
		expect(agents.stats.reads).toBe(0);
		expect(prep.taken).toBeLessThanOrEqual(MAX_CANDIDATES);
	});
	it("P2b", () => {
		const offline = probeArray(N, () => ({ online: false, dev: [] }));
		const prep = newMeter(WORK_LIMIT);
		const out = collectPackageNames([], offline.arr, prep);
		expect(offline.stats.reads).toBeLessThanOrEqual(MAX_CANDIDATES);
		expect(prep.taken).toBeLessThanOrEqual(MAX_CANDIDATES);
		expect(out.length).toBe(0);
		expect(methodNames(offline.stats)).toBe("");
	});
	it("P2c", () => {
		const dev = probeArray(N, (i) => ({ name: `dev_${i}` }));
		const out = collectPackageNames([], [{ online: true, dev: dev.arr }], newMeter(WORK_LIMIT));
		expect(dev.stats.reads).toBeLessThanOrEqual(MAX_CANDIDATES);
		expect(out.length).toBeLessThanOrEqual(MAX_CANDIDATES);
		expect(methodNames(dev.stats)).toBe("");
	});
	it("P2d", () => {
		const names = Array.from({ length: 1000 }, (_, i) => `${"x".repeat(100_000)}${i}`);
		const prep = newMeter(WORK_LIMIT);
		const out = collectPackageNames(names, [], prep);
		expect(prep.left).toBeGreaterThanOrEqual(0);
		expect(out.length).toBeLessThanOrEqual(Math.floor(WORK_LIMIT / 100_001));
		expect(out.length).toBeGreaterThanOrEqual(190);
	});
	it("P2e", () => {
		const out = collectPackageNames(
			["a", "a", "b"],
			[
				{ online: true, dev: [{ name: "a" }, { name: "c" }, { name: "c" }] },
				{ online: false, dev: [{ name: "z" }] },
			],
			newMeter(WORK_LIMIT),
		);
		expect([...out].sort()).toEqual(["a", "b", "c"]);
	});
	it("P2f", () => {
		const prep = newMeter(5000);
		const out = collectPackageNames(
			Array.from({ length: 3000 }, (_, i) => `n${i}`),
			[],
			prep,
		);
		expect(5000 - prep.left).toBeLessThanOrEqual(5000);
		expect(prep.out).toBe(true);
		expect(out.length).toBeLessThan(3000);
	});
	it("P2g", () => {
		const prep = newMeter(100);
		collectPackageNames(
			Array.from({ length: 1000 }, () => ""),
			[],
			prep,
		);
		expect([prep.taken, prep.left, prep.out]).toEqual([100, 0, true]);
	});
	it("P2h", () => {
		const published = Array.from({ length: 50 }, (_, i) => `p${i}`);
		const agents = [{ online: true, dev: [{ name: "d1" }, { name: "d2" }] }];
		const { calls } = spyOnArrays(WHOLE_ARRAY_METHODS, () => {
			collectPackageNames(published, agents, newMeter(WORK_LIMIT));
			similarWithWork("p1", toSource(published), WORK_LIMIT);
			sourceOf(published, (x) => x);
			listedNames(published, (x) => x, newMeter(WORK_LIMIT));
		});
		expect(calls.map((c) => c.name)).toEqual([]);
	});
});

describe("P3", () => {
	const letters = ["a", "b", "c", "-", "_", "d"];
	const cases = () => {
		const r = rng(31);
		const word = (most: number) => {
			let s = "";
			const n = 1 + Math.floor(r() * most);
			for (let i = 0; i < n; i++) s += letters[Math.floor(r() * letters.length)];
			return s;
		};
		return Array.from({ length: 2000 }, () => {
			const published = Array.from({ length: Math.floor(r() * 6) }, () => word(5));
			const agents = Array.from({ length: Math.floor(r() * 4) }, () => ({
				online: r() < 0.6,
				dev: Array.from({ length: Math.floor(r() * 4) }, () => ({ name: word(5) })),
			}));
			const old = [
				...new Set([
					...published,
					...agents.filter((a) => a.online).flatMap((a) => a.dev.map((d) => d.name)),
				]),
			].sort();
			const mine = collectPackageNames([...new Set(published)], agents, newMeter(WORK_LIMIT));
			return { old, mine, id: word(5) };
		});
	};
	const all = cases();
	it("P3", () => {
		const bad = all.filter((c) => JSON.stringify([...c.mine].sort()) !== JSON.stringify(c.old));
		expect(bad.length).toBe(0);
	});
	it("P3b", () => {
		const bad = all.filter(
			(c) =>
				JSON.stringify(similarWithWork(c.id, toSource(c.old), WORK_LIMIT).ids) !==
				JSON.stringify(similarWithWork(c.id, toSource(c.mine), WORK_LIMIT).ids),
		);
		expect(bad.length).toBe(0);
	});
});

describe("P4", () => {
	const published = Array.from({ length: 5000 }, (_, i) => `pkg_${String(i).padStart(6, "0")}`);
	it("P4a", () => {
		const pr = prepareNames([], published, [], newer, WORK_LIMIT);
		expect(pr.work.by[PREP]).toBe(pr.names.length + sum(pr.names));
		expect(pr.work.taken).toBe(pr.names.length);
	});
	it("P4a2", () => {
		const pr = prepareNames([], published, [], newer, WORK_LIMIT);
		const prepared = pr.work.by[PREP];
		const before = pr.work.left;
		const res = similarWithWork("pkg_check", toSource(pr.names), WORK_LIMIT, pr.work);
		expect(res.meter).toBe(pr.work);
		expect(pr.work.by[KIND_NAME] as number).toBeGreaterThan(0);
		expect(pr.work.by[PREP]).toBe(prepared);
		expect(weighted(pr.work)).toBe(pr.work.limit - pr.work.left);
		expect(pr.work.limit - pr.work.left).toBeLessThanOrEqual(WORK_LIMIT);
		expect(before - pr.work.left).toBeGreaterThan(0);
	});
	it("P4b", () => {
		const small = prepareNames(
			[],
			Array.from({ length: 300 }, (_, i) => `p${String(i).padStart(9, "0")}`),
			[],
			newer,
			5000,
		);
		const left0 = small.work.left;
		const res = similarWithWork("p000000150", toSource(small.names), 5000, small.work);
		expect(left0).toBe(5000 - 300 * 11);
		expect(small.work.limit - small.work.left).toBeLessThanOrEqual(5000);
		expect(left0 - small.work.left).toBeLessThanOrEqual(left0);
		expect(small.work.by[KIND_NAME] as number).toBeGreaterThan(0);
		expect(small.work.out).toBe(true);
		expect(res.meter).toBe(small.work);
	});
	it("P4c", () => {
		const huge = prepareNames(
			[],
			Array.from({ length: 1000 }, (_, i) => `${"x".repeat(100_000)}${i}`),
			[],
			newer,
			WORK_LIMIT,
		);
		const leftAfterPrep = huge.work.left;
		const res = similarWithWork("xxxxxxxx", toSource(huge.names), WORK_LIMIT, huge.work);
		expect(leftAfterPrep).toBeLessThan(100_001 + 2);
		expect(huge.work.limit - huge.work.left).toBeLessThanOrEqual(WORK_LIMIT);
		expect(weighted(huge.work)).toBe(huge.work.limit - huge.work.left);
		expect(res.meter).toBe(huge.work);
	});
	it("P4d", () => {
		const meter = newMeter(1000);
		similarNodeIds("abcdef", { count: 5, at: (i) => `abcde${i}` }, meter);
		expect(meter.by[KIND_NAME] as number).toBeGreaterThan(0);
		expect(meter.limit - meter.left).toBeGreaterThan(0);
		expect(meter.limit - meter.left).toBeLessThanOrEqual(1000);
	});
});

describe("P5", () => {
	it("P5a", () => {
		const big = probeArray(N, (i) => `1.${i}`);
		const got = takeVersions(big.arr, newMeter(WORK_LIMIT));
		expect(big.stats.reads).toBeLessThanOrEqual(MAX_VERSIONS);
		expect(methodNames(big.stats)).toBe("");
		expect(got.length).toBe(MAX_VERSIONS);
	});
	it("P5b", () => {
		const exact = probeArray(MAX_VERSIONS, (i) => `1.${i}`);
		takeVersions(exact.arr, newMeter(WORK_LIMIT));
		const over = probeArray(MAX_VERSIONS + 1, (i) => `1.${i}`);
		const got = takeVersions(over.arr, newMeter(WORK_LIMIT));
		expect(exact.stats.reads).toBe(MAX_VERSIONS);
		expect(over.stats.reads).toBe(MAX_VERSIONS);
		expect(got.length).toBe(MAX_VERSIONS);
	});
	it("P5c", () => {
		const rows = [
			"1.0",
			"1".repeat(VERSION_FETCH_CHARS),
			"2.0",
			"3".repeat(1_000_000),
			"4.0",
			"5".repeat(VERSION_MAX_CHARS),
		];
		const meter = newMeter(WORK_LIMIT);
		expect(takeVersions(rows, meter)).toEqual(["1.0", "2.0", "4.0", "5".repeat(VERSION_MAX_CHARS)]);
		expect(meter.by[PREP]).toBe(rows.length + sum(rows));
	});
	it("P5d", () => {
		const meter = newMeter(100);
		const got = takeVersions(
			Array.from({ length: 50 }, () => "1.2.3.4.5"),
			meter,
		);
		expect(meter.out).toBe(true);
		expect(meter.limit - meter.left).toBeLessThanOrEqual(100);
		expect(got.length).toBe(10);
		expect(weighted(meter)).toBe(meter.limit - meter.left);
	});
	it("P5e", () => {
		const rows = Array.from({ length: 5000 }, (_, i) => `1.${5000 - i}`);
		const { result, calls } = spyOnArrays(["sort"], () =>
			prepareNames([rows, ["2.0", "10.0", "9.0"]], [], [], newer, WORK_LIMIT),
		);
		expect(Math.max(...calls.map((c) => c.length))).toBeLessThanOrEqual(MAX_VERSIONS);
		expect(calls.length).toBeGreaterThanOrEqual(2);
		expect(result.versions[0]?.length).toBe(MAX_VERSIONS);
		expect(result.versions[1]).toEqual(["10.0", "9.0", "2.0"]);
	});
	it("P5f", () => {
		const rows = [
			["1.0", "2.0"],
			["3.10", "3.9"],
		];
		const published = ["pkg_a", "pkg_b"];
		const pr = prepareNames(rows, published, [], newer, WORK_LIMIT);
		const versionCharge = rows.flat().length + sum(rows.flat());
		const nameCharge = published.length + sum(published);
		expect(pr.work.by[PREP]).toBe(versionCharge + nameCharge);
		expect(pr.work.taken).toBe(published.length);
		expect(weighted(pr.work)).toBe(pr.work.limit - pr.work.left);
	});
	it("P5g", () => {
		const rows = Array.from({ length: 300 }, () =>
			Array.from({ length: MAX_VERSIONS }, (_, i) => `1.${i}`),
		);
		const published = Array.from({ length: MAX_CANDIDATES }, (_, i) => `p${i}`);
		const pr = prepareNames(rows, published, [], newer, WORK_LIMIT);
		expect(pr.versions.every((v) => v.length === MAX_VERSIONS)).toBe(true);
		expect(pr.names.length).toBe(MAX_CANDIDATES);
		expect(pr.work.taken).toBe(MAX_CANDIDATES);
	});

	const version = (r: () => number) =>
		`${Math.floor(r() * 9)}.${Math.floor(r() * 30)}.${Math.floor(r() * 5)}`;
	it("P5h", () => {
		const r = rng(53);
		let bad = 0;
		for (let t = 0; t < 500; t++) {
			const rows = Array.from({ length: 1 + Math.floor(r() * 150) }, () => version(r));
			const mine = prepareNames([rows], [], [], newer, WORK_LIMIT).versions[0];
			if (JSON.stringify([...rows].sort(newer)) !== JSON.stringify(mine)) bad++;
		}
		expect(bad).toBe(0);
	});
	it("P5i", () => {
		const r = rng(953);
		let bad = 0;
		for (let t = 0; t < 200; t++) {
			const rows = Array.from({ length: MAX_VERSIONS + 1 + Math.floor(r() * 300) }, () =>
				version(r),
			);
			const mine = prepareNames([rows], [], [], newer, WORK_LIMIT).versions[0];
			if (JSON.stringify(rows.slice(0, MAX_VERSIONS).sort(newer)) !== JSON.stringify(mine)) bad++;
		}
		expect(bad).toBe(0);
	});
});

describe("P6", () => {
	const joined = (l: { texts: string[] }) => l.texts.join("、");
	it("P6a", () => {
		const huge = Array.from({ length: 30 }, (_, i) =>
			String.fromCharCode(97 + (i % 26)).repeat(1_000_000),
		);
		const meter = newMeter(WORK_LIMIT);
		const l = listedNames(huge, (x) => x, meter);
		expect(l.texts.length).toBe(1);
		expect(l.whole).toBe(0);
		expect(l.texts[0]?.length).toBe(MAX_LISTED_CHARS);
		expect(l.texts[0]?.endsWith("…")).toBe(true);
		expect(meter.by[LIST]).toBe(16 + 1_000_000);
		expect(weighted(meter)).toBe(meter.limit - meter.left);
	});
	it("P6b", () => {
		const hundred = Array.from({ length: 30 }, (_, i) => String(i % 10).repeat(100));
		const meter = newMeter(WORK_LIMIT);
		const l = listedNames(hundred, (x) => x, meter);
		expect(l.texts.length).toBe(21);
		expect(l.whole).toBe(20);
		expect(l.texts[20]?.length).toBe(28);
		expect(l.texts[20]?.endsWith("…")).toBe(true);
		expect(joined(l).length).toBe(MAX_LISTED_CHARS);
		expect(meter.by[LIST]).toBe(21 * 116);
	});
	it("P6c", () => {
		const fit = Array.from({ length: 30 }, () => "z".repeat(66));
		const l = listedNames(fit, (x) => x, newMeter(WORK_LIMIT));
		expect(l.texts.length).toBe(30);
		expect(l.whole).toBe(30);
		expect(joined(l).length).toBe(2009);
	});
	it("P6d", () => {
		const l = listedNames(
			["a".repeat(MAX_LISTED_CHARS - 1), "bbbbb"],
			(x) => x,
			newMeter(WORK_LIMIT),
		);
		expect(l.texts.length).toBe(1);
		expect(l.whole).toBe(1);
		expect(joined(l).length).toBe(MAX_LISTED_CHARS - 1);
	});
	it("P6e", () => {
		const dead = newMeter(10);
		dead.out = true;
		const probe = probeArray(100, (i) => `n${i}`);
		const l = listedNames(probe.arr, (x) => x, dead);
		expect(l.texts.length).toBe(0);
		expect(probe.stats.reads).toBe(0);
		expect(dead.by[LIST]).toBe(0);
	});
	it("P6f", () => {
		const tiny = newMeter(15);
		const probe = probeArray(100, (i) => `n${i}`);
		const l = listedNames(probe.arr, (x) => x, tiny);
		expect(l.texts.length).toBe(0);
		expect(probe.stats.reads).toBe(0);
		expect(tiny.out).toBe(true);
	});
	it("P6g", () => {
		const names = Array.from({ length: 30 }, (_, i) => `node_${i}_${"x".repeat(i)}`);
		const full = listedNames(names, (x) => x, newMeter(WORK_LIMIT)).texts;
		let bad = 0;
		let firstBad = -1;
		for (let limit = 0; limit <= 1500; limit++) {
			const meter = newMeter(limit);
			const r = listedNames(names, (x) => x, meter);
			const prefix = JSON.stringify(r.texts) === JSON.stringify(full.slice(0, r.texts.length));
			const ok =
				prefix &&
				meter.limit - meter.left <= limit &&
				weighted(meter) === meter.limit - meter.left &&
				(r.texts.length === full.length || meter.out);
			if (!ok) {
				bad++;
				if (firstBad < 0) firstBad = limit;
			}
		}
		expect({ bad, firstBad }).toEqual({ bad: 0, firstBad: -1 });
	});
	it("P6h", () => {
		const names = Array.from({ length: 2000 }, (_, i) => `abcdefgh${i}`);
		const meter = newMeter(3000);
		similarWithWork(
			"abcdefgh",
			sourceOf(names, (x) => x),
			3000,
			meter,
		);
		const l = listedNames(names, (x) => x, meter);
		expect(meter.out).toBe(true);
		expect(l.texts.length).toBe(0);
	});
	it("P6i", () => {
		const message = (l: { texts: string[] }) =>
			l.texts.length ? `，有：${l.texts.join("、")}` : "";
		const ids = Array.from(
			{ length: 40 },
			(_, i) => `${`${i}`.padStart(2, "0")}${"n".repeat(5_000_000)}`,
		);
		const nodes = ids.map((id) => ({ id, name: `显示名${id.slice(0, 2)}` }));
		const m1 = newMeter(WORK_LIMIT);
		const sim1 = similarNodeIds(
			"没有这个",
			sourceOf(nodes, (n) => n.id),
			m1,
		);
		const l1 = listedNames(nodes, (n) => `${n.name}（${n.id}）`, m1);
		const choices1 = nodes.slice(0, l1.whole).map((n) => n.id);
		const m2 = newMeter(WORK_LIMIT);
		const types = ids.map((id) => ({ name: id }));
		const sim2 = similarNodeIds(
			"没有这个",
			sourceOf(types, (t) => t.name),
			m2,
		);
		const l2 = listedNames(types, (t) => t.name, m2);
		expect(sim1.length).toBe(0);
		expect(sim2.length).toBe(0);
		expect(message(l1).length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 4);
		expect(message(l2).length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 4);
		expect(sum(choices1)).toBeLessThanOrEqual(MAX_LISTED_CHARS);
		expect(weighted(m1)).toBe(m1.limit - m1.left);
		expect(weighted(m2)).toBe(m2.limit - m2.left);
		expect(m1.limit - m1.left).toBeLessThanOrEqual(WORK_LIMIT);
		expect(m2.limit - m2.left).toBeLessThanOrEqual(WORK_LIMIT);
	});
	it("P6j", () => {
		const meter = newMeter(WORK_LIMIT);
		const versions = Array.from({ length: MAX_VERSIONS }, (_, i) => `1.${i}`);
		const l = listedNames(versions, (x) => x, meter);
		expect(l.texts.length).toBe(MAX_LISTED);
		expect(l.whole).toBe(MAX_LISTED);
		expect(meter.by[LIST]).toBe(MAX_LISTED * 16 + sum(versions.slice(0, MAX_LISTED)));
	});
});
