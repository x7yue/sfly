// 打码一个 JSON 值（maskValue / maskRecord）和 secret 值里的叶子（shortLeafCount）：值很大时也能处理；
// 结果和以前一样（没有变化的是同一个对象，有变化的只换变化的部分）。
import { SECRET_MASK as MASK } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	type MaskTally,
	maskRecord,
	maskValue,
	secretSetOf,
	shortLeafCount,
} from "../src/logs/secrets.js";

function nested(depth: number, leaf: unknown): unknown {
	let value = leaf;
	for (let i = 0; i < depth; i++) value = [value];
	return value;
}

function nestedObject(depth: number, leaf: unknown): unknown {
	let value = leaf;
	for (let i = 0; i < depth; i++) value = { k: value };
	return value;
}

const secrets = secretSetOf(["s3cr3t-value"]);
const tallyOf = (): MaskTally => ({ units: 0, limit: Number.POSITIVE_INFINITY });

describe("打码：很大的值", () => {
	it("很大的数组、对象也能处理：其中的 secret 值被换成掩码", () => {
		const depth = 200_000;
		const masked = maskValue(nested(depth, "x s3cr3t-value y"), secrets);
		let value: unknown = masked;
		for (let i = 0; i < depth; i++) value = (value as unknown[])[0];
		expect(value).toBe(`x ${MASK} y`);
		const objects = maskValue(nestedObject(depth, "s3cr3t-value"), secrets);
		let inner: unknown = objects;
		for (let i = 0; i < depth; i++) inner = (inner as { k: unknown }).k;
		expect(inner).toBe(MASK);
	});

	it("值变大，处理依然正常完成", () => {
		const cost = (depth: number) => {
			const tally = tallyOf();
			maskRecord({ value: nested(depth, "a s3cr3t-value") }, secrets, tally);
			return tally.units;
		};
		expect(cost(8000) / cost(4000)).toBeLessThan(5);
		expect(cost(8001) / cost(8000)).toBeLessThan(1.1);
	});
});

describe("打码：结果不变", () => {
	it("没有任何变化的值是同一个对象", () => {
		const value = { a: [1, "two", { b: null }], c: "plain" };
		expect(maskValue(value, secrets)).toBe(value);
		expect(maskRecord(value, secrets)).toBe(value);
	});

	it("有变化时只复制变化的那一路，其余原样；键不打码", () => {
		const untouched = { n: 1 };
		const value = { "s3cr3t-value": [untouched, "a s3cr3t-value", ["x"]], other: untouched };
		const masked = maskValue(value, secrets) as typeof value;
		expect(masked).toEqual({ "s3cr3t-value": [{ n: 1 }, `a ${MASK}`, ["x"]], other: { n: 1 } });
		expect(masked.other).toBe(untouched);
		expect(masked["s3cr3t-value"][0]).toBe(untouched);
		expect(masked["s3cr3t-value"][2]).toBe(value["s3cr3t-value"][2]);
	});

	it("数字、布尔：整个等于 secret 值时换成掩码，别的不动", () => {
		const set = secretSetOf([4242, true]);
		expect(maskValue([4242, 4243, true, false, null], set)).toEqual([
			MASK,
			4243,
			MASK,
			false,
			null,
		]);
	});

	it("整个对象、数组等于 secret 对象时整个换成掩码（键的顺序不同也算相同）", () => {
		const set = secretSetOf([{ a: "longer-leaf-1", b: ["longer-leaf-2"] }]);
		const same = { b: ["longer-leaf-2"], a: "longer-leaf-1" };
		expect(maskValue({ out: same, keep: [1] }, set)).toEqual({ out: MASK, keep: [1] });
		expect(maskValue([same, [same]], set)).toEqual([MASK, [MASK]]);
	});

	it("顺序：键值对和数组元素按原来的先后处理，计数和以前一样", () => {
		const tally = tallyOf();
		maskRecord({ first: "ab", second: ["cd", { third: "ef" }] }, secrets, tally);
		// 计数和以前一样。
		expect(tally.units).toBe(
			// 顶层键 first、second
			6 +
				7 +
				// first 的值、second 的值
				3 +
				1 +
				// second 里：cd、第二个对象、它的键 third、值 ef
				3 +
				1 +
				6 +
				3,
		);
	});
});

describe("secret 值里的叶子", () => {
	it("很大的值也能数出其中的短叶子", () => {
		expect(shortLeafCount(nested(200_000, "ab"))).toBe(1);
		expect(shortLeafCount(nestedObject(200_000, 7))).toBe(1);
	});

	it("个数、不算布尔和空串，和以前一样", () => {
		expect(
			shortLeafCount({ a: "ab", b: ["abcd", " x ", 12, 12345, true, ""], c: { d: null } }),
		).toBe(3);
		expect(shortLeafCount("ab")).toBe(0);
	});
});
