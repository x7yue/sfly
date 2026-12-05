import { describe, expect, it } from "vitest";
import { descriptionParagraphs } from "./node-description";

const previous = (description: string | undefined): string[] =>
	(description ?? "")
		.split(/\n\s*\n/)
		.map((paragraph) => paragraph.replace(/\s*\n\s*/g, " ").trim())
		.filter((paragraph) => paragraph !== "");

function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const PIECES = [
	" ",
	" ",
	"\n",
	"\n",
	"\t",
	"\r",
	"\r\n",
	"\v",
	"\f",
	"\u3000",
	"\u00a0",
	"\u2028",
	"\u2029",
	"\ufeff",
	"a",
	"b",
	"请求",
	"。",
	"\n\n",
	" \n \n ",
];

describe("节点说明分段与旧写法一致", () => {
	it("固定种子的随机串", () => {
		const next = random(20261205);
		for (let i = 0; i < 40000; i++) {
			const length = Math.floor(next() * 14);
			let value = "";
			for (let j = 0; j < length; j++) {
				value += PIECES[Math.floor(next() * PIECES.length)];
			}
			expect(descriptionParagraphs(value), JSON.stringify(value)).toEqual(previous(value));
		}
	});

	const cases: Record<string, string | undefined> = {
		未提供: undefined,
		空串: "",
		只有空白: " \t\u3000\u00a0",
		只有换行: "\n\n\n",
		首尾空白: "  a  ",
		折行两侧都有空白: "a \t \n \t b",
		只有一侧有空白: "a\n  b\nc  \nd",
		段内的空白里没有换行: "a \t\u3000 b",
		连续空行: "a\n\n\n\nb",
		只有空白的行: "a\n \t \nb",
		回车换行: "a\r\nb\r\n\r\nc",
		单独的回车: "a\rb",
		行分隔符: "a\u2028b\u2029c",
		末尾换行: "a\n",
		开头换行: "\na",
		全角空白折行: "a\u3000\n\u3000b",
		不间断空格折行: "a\u00a0\nb",
		字节序标记折行: "a\ufeff\nb",
	};
	for (const [name, value] of Object.entries(cases)) {
		it(`边角：${name}`, () => {
			expect(descriptionParagraphs(value)).toEqual(previous(value));
		});
	}
});

describe("节点说明分段的耗时", () => {
	const MIB = 1024 * 1024;
	const shapes: Record<string, string> = {
		样本1: `a${" ".repeat(MIB)}b`,
		样本2: `${"\u3000".repeat(MIB)}x`,
		样本3: `a${" \t".repeat(MIB / 2)}b`,
		样本4: `a${" ".repeat(MIB)}\nb`,
		样本5: `a${" \n".repeat(MIB / 2)}b`,
		样本6: "\n".repeat(MIB),
	};
	for (const [name, value] of Object.entries(shapes)) {
		it(`1 MiB：${name}`, () => {
			const start = performance.now();
			descriptionParagraphs(value);
			expect(performance.now() - start).toBeLessThan(1000);
		});
	}
});
