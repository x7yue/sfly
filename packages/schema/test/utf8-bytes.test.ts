import { afterEach, describe, expect, it, vi } from "vitest";
import { DiagnosticBudget, jsonBytes, scanJson } from "../src/json-size.js";
import { UTF8_CHUNK_UNITS, utf8BytesWithin, utf8Length } from "../src/utf8-bytes.js";

const SLACK = 3 * (UTF8_CHUNK_UNITS + 1);
const utf8 = new TextEncoder();

/** 旁路记录 `Buffer.byteLength` 实际读过的每一段的真实 UTF-8 字节数。 */
function readBytesOf(run: () => void): number {
	const spy = vi.spyOn(Buffer, "byteLength");
	run();
	return spy.mock.calls.reduce((sum, call) => sum + utf8.encode(call[0] as string).byteLength, 0);
}

describe("utf8BytesWithin：按块数 UTF-8 字节，超过额度就停", () => {
	afterEach(() => vi.restoreAllMocks());

	const pieces = ["a", "é", "汉", "😀", "\ud800", "\udc00", "\ud83d", "\ude00"];
	// 固定的伪随机序列：把各种字符、代理对和孤立代理项排在块边界的前后。
	function sample(seed: number, length: number): string {
		let state = seed;
		let out = "";
		while (out.length < length) {
			state = (state * 1103515245 + 12345) % 2147483648;
			out += pieces[state % pieces.length];
		}
		return out;
	}

	it("没超过额度时数得和 Buffer.byteLength 一样，包括落在块边界上的代理对", () => {
		for (const seed of [1, 2, 3, 4, 5]) {
			const text = sample(seed, 3 * UTF8_CHUNK_UNITS + 17);
			const run = utf8BytesWithin(text, 1 << 30);
			expect(run.complete).toBe(true);
			expect(run.bytes).toBe(Buffer.byteLength(text));
			expect(run.units).toBe(text.length);
		}
		for (const pad of [UTF8_CHUNK_UNITS - 2, UTF8_CHUNK_UNITS - 1, UTF8_CHUNK_UNITS]) {
			for (const tail of ["😀", "\ud83d", "\ude00", "😀😀", "x", ""]) {
				const text = `${"a".repeat(pad)}${tail}${"汉".repeat(5)}`;
				expect(utf8BytesWithin(text, 1 << 30).bytes).toBe(Buffer.byteLength(text));
			}
		}
	});

	it("额度恰好够时精确，少一个字节时是下界", () => {
		const text = sample(9, 2 * UTF8_CHUNK_UNITS + 5);
		const exact = Buffer.byteLength(text);
		expect(utf8BytesWithin(text, exact)).toMatchObject({ bytes: exact, complete: true });
		const short = utf8BytesWithin(text, exact - 1);
		expect(short.complete).toBe(false);
		expect(short.bytes).toBeGreaterThan(exact - 1);
		expect(short.bytes).toBeLessThanOrEqual(exact);
	});

	it.each([
		"汉",
		"😀",
		"\ud800",
		"é",
	])("码元数没超过额度、真实字节数是它的整数倍（%s）：读过的字节数不超过额度加一块", (unit) => {
		const max = 1 << 20;
		const text = unit.repeat(Math.floor(max / unit.length));
		let result: ReturnType<typeof utf8BytesWithin> | undefined;
		const read = readBytesOf(() => {
			result = utf8BytesWithin(text, max);
		});
		expect(Buffer.byteLength(text)).toBeGreaterThan(max);
		expect(result?.complete).toBe(false);
		expect(read).toBeLessThanOrEqual(max + SLACK);
		expect(read).toBeLessThan(Buffer.byteLength(text));
	});

	it("码元数超过额度的一个字节也不读", () => {
		const read = readBytesOf(() => {
			expect(utf8BytesWithin("a".repeat(101), 100)).toEqual({
				bytes: 101,
				units: 0,
				complete: false,
			});
		});
		expect(read).toBe(0);
	});

	it("空串", () => {
		expect(utf8BytesWithin("", 0)).toEqual({ bytes: 0, units: 0, complete: true });
		expect(utf8Length("")).toBe(0);
	});
});

describe("scanJson 里的字符串：按块数，额度用完就停", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each([
		["汉", 3],
		["😀", 2],
		["\ud800", 6],
		["\u0001", 6],
		["a", 1],
	])("额度 B、单个字符串 %s（每个码元 %d 字节）：读过的码元数不超过 B 除以每码元字节数加一块", (unit, perUnit) => {
		const budget = 1 << 20;
		const text = unit.repeat(Math.floor(budget / unit.length));
		const spent = new DiagnosticBudget(budget);
		const size = scanJson(text, spent);
		expect(size.complete).toBe(false);
		expect(size.bytes).toBeGreaterThan(budget);
		expect(spent.unitsRead).toBeLessThanOrEqual(Math.ceil(budget / perUnit) + UTF8_CHUNK_UNITS + 1);
	});

	it("汉字：Buffer 读过的字节数不超过额度加一块", () => {
		const budget = 1 << 20;
		const text = "汉".repeat(budget - 2);
		let size: ReturnType<typeof jsonBytes> | undefined;
		const read = readBytesOf(() => {
			size = jsonBytes(text, budget);
		});
		expect(size?.complete).toBe(false);
		expect(read).toBeLessThanOrEqual(budget + SLACK);
	});

	it("有转义的块也和 JSON.stringify 的字节数一致（含落在块边界上的代理对和孤立代理项）", () => {
		for (const pad of [UTF8_CHUNK_UNITS - 2, UTF8_CHUNK_UNITS - 1, UTF8_CHUNK_UNITS]) {
			for (const tail of ["😀", "\ud83d", "\ude00", '"', "\n", "汉"]) {
				const text = `${"a".repeat(pad)}${tail}${"b".repeat(UTF8_CHUNK_UNITS + 3)}${tail}`;
				expect(jsonBytes(text, 1 << 30)).toEqual({
					bytes: Buffer.byteLength(JSON.stringify(text)),
					complete: true,
				});
			}
		}
	});
});
