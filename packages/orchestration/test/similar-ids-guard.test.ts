import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkSimilarIds, RULES, type Violation } from "./support/similar-ids-check.js";
import {
	applyEdits,
	NEGATIVES,
	type Negative,
	positives,
	RENAMES,
	renamed,
} from "./support/similar-ids-fixtures.js";

const REAL = readFileSync(new URL("../src/similar-ids.ts", import.meta.url), "utf8");

const rulesOf = (found: readonly Violation[]) => [...new Set(found.map((v) => v.rule))];
const cache = new Map<string, Violation[]>();
/** 每个反例的全部结果，只算一次。 */
const foundFor = (n: Negative) => {
	let found = cache.get(n.id);
	if (!found) {
		found = checkSimilarIds(applyEdits(REAL, n.edits));
		cache.set(n.id, found);
	}
	return found;
};

describe("真实文件", { timeout: 60_000 }, () => {
	it("G0", () => {
		expect(checkSimilarIds(REAL)).toEqual([]);
	});
});

describe("正例", { timeout: 60_000 }, () => {
	for (const p of positives(REAL)) {
		it(p.id, () => {
			expect(checkSimilarIds(p.text)).toEqual([]);
		});
	}
});

describe("反例", { timeout: 60_000 }, () => {
	for (const n of NEGATIVES) {
		it(n.id, () => {
			const found = foundFor(n);
			const rules = rulesOf(found);
			expect(found.length).toBeGreaterThan(0);
			expect(
				n.expect.some((e) => rules.includes(e)),
				`${rules.join(",")}`,
			).toBe(true);
		});
	}
});

/** 关掉某条规则后会变绿的反例（至少这些）。 */
const WITNESSES: Readonly<Record<(typeof RULES)[number], readonly string[]>> = {
	X1: ["S-X1"],
	B1: ["S-B1a", "S-B1b", "N18"],
	W1: ["S-W1", "N07"],
	W2: ["S-W2", "N32"],
	W3: ["S-W3"],
	R1: ["S-R1", "N05", "N28", "N29"],
	R2: ["S-R2", "N17"],
	C1: ["S-C1", "N09", "N10", "N37", "N38", "N40"],
	C2: ["S-C2", "N24", "N25"],
	C3: ["S-C3a", "S-C3b", "S-C3c", "S-C3d", "N36"],
	H1: ["S-H1", "N22"],
};

describe("规则变异", { timeout: 60_000 }, () => {
	for (const rule of RULES) {
		it(`关掉 ${rule}`, () => {
			const turned = NEGATIVES.filter((n) => {
				const found = foundFor(n);
				return found.length > 0 && found.every((v) => v.rule === rule);
			}).map((n) => n.id);
			expect(turned).toEqual(expect.arrayContaining([...WITNESSES[rule]]));
		});
	}
});

describe("改名", { timeout: 60_000 }, () => {
	for (const item of RENAMES) {
		it(item.id, () => {
			const found = checkSimilarIds(renamed(REAL, item));
			expect(found.map((v) => v.rule)).toEqual(["NAMES"]);
			expect(found[0]?.msg).toBe(
				`检查找不到预期的名字 ${item.name}：若是改了名，请同步改 similar-ids-check.ts 里的名字表`,
			);
		});
	}
});
