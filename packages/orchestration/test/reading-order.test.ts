import { describe, expect, it } from "vitest";
import { readingOrder } from "../src/index.js";

// 阅读顺序（画布的大纲按它排）：先上后下，同一行从左到右。

const at = (id: string, x: number, y: number) => ({ id, position: { x, y } });
const ids = (nodes: readonly { id: string }[]) => nodes.map((n) => n.id);

describe("readingOrder", () => {
	it("先上后下，同一行从左到右", () => {
		const nodes = [at("c", 600, 300), at("a", 100, 40), at("b", 400, 60), at("d", 90, 320)];
		expect(ids(readingOrder(nodes))).toEqual(["a", "b", "d", "c"]);
	});

	it("纵向错开不到半张卡片的算同一行，按横坐标排", () => {
		const nodes = [at("right", 500, 40), at("left", 0, 0), at("below", 0, 200)];
		expect(ids(readingOrder(nodes))).toEqual(["left", "right", "below"]);
		// b 只比 a 高 10，和 a 算同一行，排在 a 右边。
		expect(ids(readingOrder([at("b", 300, 0), at("a", 0, 10), at("c", 0, 500)]))).toEqual([
			"a",
			"b",
			"c",
		]);
	});

	it("位置完全相同时按 ID，结果不受输入顺序影响；没有节点时为空", () => {
		expect(ids(readingOrder([at("y", 0, 0), at("x", 0, 0)]))).toEqual(["x", "y"]);
		expect(readingOrder([])).toEqual([]);
	});
});
