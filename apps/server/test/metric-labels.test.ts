// 单元：指标点的标签与声明的标签键是否一致（src/metrics/labels.ts）。标签键叫 `__proto__`、`constructor`、`toString` 时（#917）
// 只认点上自有的键：点上没有声明的键时不会读到原型上的同名属性、把点当成对的收下。
import { describe, expect, it } from "vitest";
import { labelsMatch } from "../src/metrics/labels.js";

/** 用 JSON 建标签（和 Agent 发来、库里读回来的一样，`__proto__` 是自有的键）。 */
const labels = (json: string) => JSON.parse(json) as Record<string, string>;

describe("labelsMatch：标签键叫 __proto__、constructor、toString（#917）", () => {
	for (const key of ["__proto__", "constructor", "toString"]) {
		it(`声明了 ${key}：点上给了它就收下，点上给的是别的键就丢掉`, () => {
			expect(labelsMatch(labels(`{"${key}": "a"}`), [key])).toBe(true);
			expect(labelsMatch(labels('{"host": "a"}'), [key])).toBe(false);
			expect(labelsMatch(labels(`{"host": "a", "${key}": ""}`), ["host", key])).toBe(false);
		});
	}
});
