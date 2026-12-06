import { describe, expect, it } from "vitest";
import { inputsTooLargeMessage, SHOWN_NAME_MAX_BYTES, shownName } from "../src/inputs-too-large.js";

const base = { subject: "节点 sink（pkg/sink）", of: "message", limit: 4_194_304 } as const;
const MIB = 1024 * 1024;

describe("inputsTooLargeMessage", () => {
	it("精确值写「N 字节」，下界写「至少 N 字节」", () => {
		const exact = inputsTooLargeMessage({
			...base,
			size: 5_000_462,
			exact: true,
			inputs: [],
			unlisted: 0,
		});
		expect(exact).toContain("派发消息 5000462 字节");
		expect(exact).not.toContain("至少");
		const lower = inputsTooLargeMessage({
			...base,
			size: 5_000_462,
			exact: false,
			inputs: [],
			unlisted: 0,
		});
		expect(lower).toContain("派发消息至少 5000462 字节");
	});

	it("写明上限和改传产物引用的办法，没有输入的值", () => {
		const text = inputsTooLargeMessage({
			...base,
			size: 5_000_000,
			exact: true,
			inputs: [{ name: "a", bytes: MIB, exact: true }],
			unlisted: 0,
		});
		expect(text).toContain("4194304 字节");
		expect(text).toContain("ctx.artifacts.save");
		expect(text).toContain("a 1.00 MiB");
	});

	it("只列最大的三个，标明个数和没统计到的个数", () => {
		const inputs = ["a", "b", "c", "d", "e"].map((name, i) => ({
			name,
			bytes: (i + 1) * MIB,
			exact: i !== 4,
		}));
		const text = inputsTooLargeMessage({
			...base,
			size: 20 * MIB,
			exact: true,
			inputs,
			unlisted: 2,
		});
		expect(text).toContain("e 至少 5.00 MiB、d 4.00 MiB、c 3.00 MiB");
		expect(text).not.toContain("b 2.00");
		expect(text).toContain("共 7 个输入，另有 2 个输入没有统计");
	});

	it("没有逐输入列出时说明原因", () => {
		const text = inputsTooLargeMessage({
			...base,
			of: "inputs",
			size: 9 * MIB,
			exact: false,
			inputs: [],
			unlisted: 4,
		});
		expect(text).toContain("输入合计至少");
		expect(text).toContain("没有逐输入列出（共");
		expect(text).toContain("共 4 个输入");
	});

	it("很长的输入名只显示开头", () => {
		const name = "n".repeat(500);
		const text = inputsTooLargeMessage({
			...base,
			size: 5 * MIB,
			exact: true,
			inputs: [{ name, bytes: MIB, exact: true }],
			unlisted: 0,
		});
		expect(text).not.toContain(name);
		expect(text).toContain("…");
	});

	it("还有其他输入没有列出时的说明", () => {
		const listed = inputsTooLargeMessage({
			...base,
			size: 5 * MIB,
			exact: true,
			inputs: [{ name: "a", bytes: MIB, exact: true }],
			unlisted: 0,
			more: true,
		});
		expect(listed).toContain("已统计 1 个输入，另有其他输入没有统计");
		const none = inputsTooLargeMessage({
			...base,
			size: 5 * MIB,
			exact: true,
			inputs: [],
			unlisted: 0,
			more: true,
		});
		expect(none).toContain("还有其他输入没有统计");
	});
});

describe("shownName", () => {
	const bytes = (text: string) => new TextEncoder().encode(text).length;

	it("短名字原样；过长的截断并加省略号", () => {
		expect(shownName("sink")).toBe("sink");
		expect(shownName("x".repeat(64))).toBe("x".repeat(64));
		expect(shownName("x".repeat(65))).toBe(`${"x".repeat(64)}…`);
	});

	it("四字节字符的长名字也截短，不截断半个字符", () => {
		for (const name of ["𠮷".repeat(64), "𠮷".repeat(10_000), "节".repeat(500), "a𠮷".repeat(40)]) {
			const shown = shownName(name);
			expect(bytes(shown)).toBeLessThanOrEqual(SHOWN_NAME_MAX_BYTES);
			expect(shown).not.toContain("\uFFFD");
			expect(Array.from(shown).length).toBeLessThanOrEqual(65);
		}
		expect(shownName("𠮷".repeat(64))).toBe("𠮷".repeat(64));
		expect(shownName("𠮷".repeat(65))).toBe(`${"𠮷".repeat(63)}…`);
	});

	it("inputsTooLargeMessage 里的主语和输入名都经它：说明保持简短", () => {
		const text = inputsTooLargeMessage({
			subject: `节点 ${"节".repeat(100_000)}`,
			of: "message",
			size: 10,
			exact: true,
			limit: 5,
			inputs: [{ name: "𠮷".repeat(100_000), bytes: 10, exact: true }],
			unlisted: 0,
		});
		expect(bytes(text)).toBeLessThan(1500);
	});
});
