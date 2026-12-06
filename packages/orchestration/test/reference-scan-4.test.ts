import { describe, expect, it } from "vitest";
import {
	type Hit,
	KIND_LITERAL,
	KIND_UNDECIDABLE,
	makeCodeScanner,
	RULES,
	type Rule,
	type ScanOptions,
} from "./support/reference-tree-check.js";
import {
	BEHAVIOR_IDS,
	BRANCH_IDS,
	type CodeOnly,
	DYNAMIC_RED,
	ESCAPED_RED,
	type Fixture,
	GREEN,
	NORMALIZED_IDS,
	ORDINARY_GREEN,
	RAW_SYMBOL_IDS,
	RED_FIRST,
	RED_SECOND,
	RED_THIRD,
} from "./support/reference-tree-fixtures.js";

// 所有夹具放进同一个程序，每个夹具是一个独立文件；规则变异时复用这个程序，只重新扫描。
const REDS: readonly Fixture[] = [
	...ESCAPED_RED,
	...DYNAMIC_RED,
	...RED_FIRST,
	...RED_SECOND,
	...RED_THIRD,
];
const GREENS: readonly CodeOnly[] = [...ORDINARY_GREEN, ...GREEN];
const ALL: readonly CodeOnly[] = [...REDS, ...GREENS];
const codes = new Map(ALL.map((f) => [f.id, f.code]));
if (codes.size !== ALL.length) throw new Error("夹具编号重复");
const scanner = makeCodeScanner(codes);

const scanAll = (options?: ScanOptions): Map<string, Hit[]> =>
	new Map(ALL.map((f) => [f.id, scanner.scan(f.id, options)]));
const redOf = (hits: Map<string, Hit[]>): Map<string, boolean> =>
	new Map([...hits].map(([id, h]) => [id, h.length > 0]));
const rulesOf = (hits: readonly Hit[]): Rule[] => [...new Set(hits.map((h) => h.rule))];

const baseHits = scanAll();
const baseRed = redOf(baseHits);
const isRed = (id: string): boolean => baseRed.get(id) === true;

describe("夹具", () => {
	for (const f of REDS) {
		it(f.id, () => {
			const hits = baseHits.get(f.id) ?? [];
			expect(hits.length, "必须红").toBeGreaterThan(0);
			expect(rulesOf(hits)).toEqual(expect.arrayContaining([...f.rules]));
		});
	}
	for (const f of GREENS) {
		it(f.id, () => {
			expect(rulesOf(baseHits.get(f.id) ?? [])).toEqual([]);
		});
	}
	for (const f of DYNAMIC_RED) {
		it(`${f.id} 类别`, () => {
			const hits = baseHits.get(f.id) ?? [];
			expect(hits.every((h) => h.kind === KIND_UNDECIDABLE)).toBe(true);
			expect(f.code.includes("${{")).toBe(false);
		});
	}
	for (const f of [...RED_FIRST, ...RED_SECOND, ...RED_THIRD]) {
		it(`${f.id} 类别`, () => {
			expect((baseHits.get(f.id) ?? []).some((h) => h.kind === KIND_LITERAL)).toBe(false);
		});
	}
});

describe("规则变异", () => {
	for (const rule of RULES) {
		it(rule, () => {
			const now = redOf(scanAll({ off: new Set<Rule>([rule]) }));
			const redToGreen = ALL.filter((f) => isRed(f.id) && now.get(f.id) === false).map((f) => f.id);
			const greenToRed = ALL.filter((f) => !isRed(f.id) && now.get(f.id) === true).map((f) => f.id);
			// 判断「已经造好的本文件正则」的规则关掉后，绿例变红；其余规则关掉后，红例变绿
			if (rule === "RMC") expect(greenToRed.length).toBeGreaterThan(0);
			else expect(redToGreen.length).toBeGreaterThan(0);
		});
	}
});

describe("行为判断变异", () => {
	it("BM1", () => {
		const now = redOf(scanAll({ behaviorOff: true }));
		for (const id of BEHAVIOR_IDS) expect(now.get(id), id).toBe(false);
		for (const id of NORMALIZED_IDS) expect(now.get(id), id).toBe(true);
	});
	it("BM7", () => {
		const now = redOf(scanAll({ rightOnly: true }));
		for (const id of BRANCH_IDS) {
			expect(isRed(id), id).toBe(true);
			expect(now.get(id), id).toBe(false);
		}
	});
	it("BM8", () => {
		const now = redOf(scanAll({ rawByText: true }));
		for (const id of RAW_SYMBOL_IDS) {
			expect(isRed(id), id).toBe(true);
			expect(now.get(id), id).toBe(false);
		}
		for (const id of ["R143", "R144"]) expect(now.get(id), id).toBe(true);
	});
	it("BM2", () => {
		const now = redOf(scanAll({ nulPlaceholder: true }));
		for (const id of ["V1", "V2"]) expect(now.get(id), id).toBe(false);
		for (const id of ["V3", "V4"]) expect(now.get(id), id).toBe(true);
	});
});

describe("成组变异", () => {
	it("BM6-ALL", () => {
		const hits = scanAll({
			off: new Set<Rule>([
				"RG",
				"RGN",
				"RGW",
				"RSY",
				"RMP",
				"RMS",
				"RM3",
				"RM4",
				"RM5",
				"RE",
				"RB",
			]),
		});
		const stillRed: Record<string, Rule[]> = {};
		for (const f of RED_SECOND) {
			const h = hits.get(f.id) ?? [];
			if (h.length > 0) stillRed[f.id] = rulesOf(h);
		}
		// 仍红的是由未关掉的更早的规则挡住的几个
		expect(stillRed).toEqual({
			R100: ["RV"],
			R101: ["RR"],
			R102: ["RR"],
			R127: ["RM2"],
			R134: ["RM2"],
			R135: ["RM1"],
		});
	});
});

describe("稳定性", () => {
	it("重复扫描结果一致", () => {
		const snapshot = (): string => JSON.stringify([...scanAll()]);
		const first = snapshot();
		for (let k = 0; k < 20; k++) expect(snapshot()).toBe(first);
		expect(first).toBe(JSON.stringify([...baseHits]));
	});
});
