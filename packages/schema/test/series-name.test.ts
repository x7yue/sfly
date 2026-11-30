// 单元：序列在图例和读数里的名字（src/series.ts 的 seriesName）。标签键叫 `__proto__`、`constructor`、`toString` 时（#917）
// 序列上没有这个键就不取值，不会把原型上的函数、对象写成名字。
import { describe, expect, it } from "vitest";
import { seriesName } from "../src/series.js";

const labels = (json: string) => JSON.parse(json) as Record<string, string>;

describe("seriesName：标签键叫 __proto__、constructor、toString（#917）", () => {
	for (const key of ["__proto__", "constructor", "toString"]) {
		it(`声明的键是 ${key}：序列上有就用它的值，没有就退回指标名`, () => {
			expect(seriesName("conn", labels(`{"${key}": "db-1"}`), [key], false)).toBe("db-1");
			expect(seriesName("conn", labels(`{"${key}": "db-1"}`), [key], true)).toBe("conn · db-1");
			expect(seriesName("conn", labels("{}"), [key], false)).toBe("conn");
			expect(seriesName("conn", labels('{"host": "db-1"}'), [key, "host"], false)).toBe("db-1");
		});
	}
});
