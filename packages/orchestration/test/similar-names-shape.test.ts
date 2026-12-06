import { describe, expect, it } from "vitest";
import {
	checkNames,
	type Finding,
	RULES,
	readTarget,
	without,
} from "./support/similar-names-check.js";
import { NEGATIVES, POSITIVES } from "./support/similar-names-fixtures.js";

// 名字序列文件的结构检查：真实文件通过，反例命中各自的规则，每条规则都有反例靠它才红。

const show = (found: readonly Finding[]) => found.map((f) => `${f.rule} L${f.line} ${f.msg}`);
const text = readTarget();

const cache = new Map<string, Finding[]>();
const findingsOf = (id: string, patch: (text: string) => string): Finding[] => {
	let found = cache.get(id);
	if (!found) {
		found = checkNames(patch(text));
		cache.set(id, found);
	}
	return found;
};

describe("Q-real", () => {
	it("Q-real", () => {
		expect(show(checkNames(text))).toEqual([]);
	});
});

describe("Q-positive", () => {
	for (const fixture of POSITIVES) {
		it(fixture.id, () => {
			expect(show(findingsOf(fixture.id, fixture.patch))).toEqual([]);
		});
	}
});

describe("Q-negative", () => {
	for (const fixture of NEGATIVES) {
		it(fixture.id, () => {
			const found = findingsOf(fixture.id, fixture.patch);
			const rules = new Set(found.map((f) => f.rule));
			for (const rule of fixture.expect) expect(rules.has(rule)).toBe(true);
			if (fixture.message !== undefined)
				expect(found.some((f) => f.msg.includes(fixture.message as string))).toBe(true);
		});
	}
});

describe("Q-rules", () => {
	for (const rule of RULES) {
		it(`R-${rule}`, () => {
			const turned = NEGATIVES.filter(
				(fixture) => without(findingsOf(fixture.id, fixture.patch), [rule]).length === 0,
			).map((fixture) => fixture.id);
			expect(turned.length).toBeGreaterThan(0);
		});
	}
});
