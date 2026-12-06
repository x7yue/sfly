// 场景文档的大小放行（orchestrations/document-size.ts）：纯函数层，不用库。
import { jsonBytes, SCENARIO_DOCUMENT_MAX_BYTES } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	assertCleared,
	DocumentSizer,
	MAX_CLEARANCE_ATTEMPTS,
	type SizeEvent,
	STALE,
	stillCurrent,
	untilFresh,
} from "../src/orchestrations/document-size.js";

const L = 1000;

/** 紧凑 JSON 恰好 n 字节的文档（`{"pad":"…"}` 本身占 10 字节）。 */
const docOfBytes = (n: number): object => ({ pad: "x".repeat(n - 10) });

const sizerWith = (events: SizeEvent[] = []) =>
	new DocumentSizer({ limit: L, probe: (event) => events.push(event) });

describe("放行：保存、编辑、恢复", () => {
	it("n ≤ L 放行，不读最新版本；n = L 通过，n = L + 1 才去读", async () => {
		for (const n of [10, L - 1, L]) {
			const events: SizeEvent[] = [];
			const cleared = await sizerWith(events).clearDocument(docOfBytes(n), "save", async () => {
				throw new Error("不该读最新版本");
			});
			expect(cleared?.kind, `n = ${n}`).toBe("pass");
			expect(events.some((event) => event.kind === "read_head")).toBe(false);
		}
		const events: SizeEvent[] = [];
		const cleared = await sizerWith(events).clearDocument(docOfBytes(L + 1), "save", async () => ({
			number: 3,
			document: docOfBytes(10),
		}));
		expect(cleared?.kind).toBe("reject");
		expect(events.some((event) => event.kind === "read_head")).toBe(true);
	});

	it("n > L：最新版本 h = n − 1 拒绝（允许的大小是精确的 h），h = n、h = n + 1 放行并记下最新版本号", async () => {
		const n = L + 50;
		const at = async (h: number) =>
			sizerWith().clearDocument(docOfBytes(n), "save", async () => ({
				number: 7,
				document: docOfBytes(h),
			}));
		expect(await at(n - 1)).toMatchObject({ kind: "reject", allowance: n - 1, headNumber: 7 });
		expect(await at(n)).toMatchObject({ kind: "against_head", headNumber: 7 });
		expect(await at(n + 1)).toMatchObject({ kind: "against_head", headNumber: 7 });
	});

	it("n > L 而最新版本不超过 L：允许的大小是 L；没有版本时同样是 L", async () => {
		const n = L + 5;
		const small = await sizerWith().clearDocument(docOfBytes(n), "save", async () => ({
			number: 2,
			document: docOfBytes(L - 100),
		}));
		expect(small).toMatchObject({ kind: "reject", allowance: L, headNumber: 2 });
		const none = await sizerWith().clearDocument(docOfBytes(n), "save", async () => ({
			number: 0,
			document: undefined,
		}));
		expect(none).toMatchObject({ kind: "reject", allowance: L, headNumber: 0 });
	});

	it("场景已经不存在：没有凭证", async () => {
		const cleared = await sizerWith().clearDocument(
			docOfBytes(L + 1),
			"save",
			async () => undefined,
		);
		expect(cleared).toBeUndefined();
	});

	it("量最新版本时数到 n − 1 就停：stopAfter 是 n − 1，不把存量量完", async () => {
		const n = L + 50;
		const events: SizeEvent[] = [];
		await sizerWith(events).clearDocument(docOfBytes(n), "save", async () => ({
			number: 1,
			document: docOfBytes(100 * n),
		}));
		const counts = events.filter((event) => event.kind === "count");
		expect(counts.map((event) => (event.kind === "count" ? event.stopAfter : 0))).toEqual([
			L,
			Number.POSITIVE_INFINITY,
			n - 1,
		]);
		const head = counts[2];
		expect(head?.kind === "count" && head.complete).toBe(false);
	});

	it("拒绝的说明：保存、恢复、复制各一句，数字是上限或精确的最新版本大小", async () => {
		const sizer = sizerWith();
		const over = await sizer.clearDocument(docOfBytes(L + 50), "save", async () => ({
			number: 1,
			document: docOfBytes(L + 20),
		}));
		if (over?.kind !== "reject") throw new Error("应该拒绝");
		expect(sizer.issue(over, "save").message).toContain(`${L + 20} 字节`);
		expect(sizer.issue(over, "save").message).toContain(`${L} 字节的上限`);
		expect(sizer.issue(over, "restore").message).toContain(`上限 ${L + 20} 字节`);
		const plain = await sizer.clearDocument(docOfBytes(L + 50), "save", async () => ({
			number: 1,
			document: docOfBytes(10),
		}));
		if (plain?.kind !== "reject") throw new Error("应该拒绝");
		expect(sizer.issue(plain, "save").message).toContain(`超过 ${L} 字节的上限`);
		expect(sizer.issue(plain, "copy").message).toContain(`超过 ${L} 字节的上限`);
	});
});

describe("放行：复制", () => {
	it("n ≤ L 也记下最新版本号；n > L 拒绝，允许的大小是 L", () => {
		const sizer = sizerWith();
		expect(sizer.clearCopy({ headNumber: 4, document: docOfBytes(L) })).toMatchObject({
			kind: "against_head",
			headNumber: 4,
		});
		expect(sizer.clearCopy({ headNumber: 4, document: docOfBytes(10) })).toMatchObject({
			kind: "against_head",
			headNumber: 4,
		});
		expect(sizer.clearCopy({ headNumber: 4, document: docOfBytes(L + 1) })).toMatchObject({
			kind: "reject",
			allowance: L,
			headNumber: 4,
		});
	});
});

describe("事务里的核对", () => {
	it("stillCurrent：只有记了最新版本号的凭证才比较（整数比较）", () => {
		const document = {};
		expect(stillCurrent({ kind: "pass", document }, 99)).toBe(true);
		expect(stillCurrent({ kind: "against_head", document, headNumber: 5 }, 5)).toBe(true);
		expect(stillCurrent({ kind: "against_head", document, headNumber: 5 }, 6)).toBe(false);
	});

	it("assertCleared：凭证是针对哪个文档对象的就只能写它；被拒绝的凭证不能写", () => {
		const a = { a: 1 };
		const b = { a: 1 };
		assertCleared({ kind: "pass", document: a }, a);
		expect(() => assertCleared({ kind: "pass", document: a }, b)).toThrow();
		expect(() => assertCleared({ kind: "against_head", document: a, headNumber: 1 }, b)).toThrow();
		expect(() =>
			assertCleared({ kind: "reject", document: a, allowance: 1, headNumber: 1 }, a),
		).toThrow();
	});

	it("untilFresh：凭证过期就重来，最多 3 次；第 2 次成功就停", async () => {
		let tries = 0;
		expect(
			await untilFresh(async () => {
				tries++;
				return tries < 2 ? STALE : "ok";
			}),
		).toBe("ok");
		expect(tries).toBe(2);
		tries = 0;
		expect(
			await untilFresh(async () => {
				tries++;
				return STALE;
			}),
		).toBe(STALE);
		expect(tries).toBe(MAX_CLEARANCE_ATTEMPTS);
		expect(MAX_CLEARANCE_ATTEMPTS).toBe(3);
	});
});

describe("上限和计量", () => {
	it("默认上限是契约里的常量，注入的上限只用于测试", () => {
		expect(new DocumentSizer().limit).toBe(SCENARIO_DOCUMENT_MAX_BYTES);
		expect(new DocumentSizer({ limit: 7 }).limit).toBe(7);
	});

	it("口径是 UTF-8 的紧凑 JSON：多字节字符、需要转义的字符都按它算", async () => {
		const sizer = new DocumentSizer({ limit: 200 });
		const document = { s: `${"好".repeat(30)}${'"\\\n'.repeat(10)}😀`, n: [1, null, true] };
		const exact = Buffer.byteLength(JSON.stringify(document));
		expect(jsonBytes(document, Number.POSITIVE_INFINITY).bytes).toBe(exact);
		for (const limit of [exact - 1, exact, exact + 1]) {
			const cleared = await new DocumentSizer({ limit }).clearDocument(
				document,
				"save",
				async () => ({
					number: 1,
					document: {},
				}),
			);
			expect(cleared?.kind, `limit = ${limit}`).toBe(limit >= exact ? "pass" : "reject");
		}
		expect(sizer.limit).toBe(200);
	});

	it("有界：几十 MiB 的文档，计数的工作量只和上限有关，和文档大小无关", async () => {
		const real = SCENARIO_DOCUMENT_MAX_BYTES;
		const documents: object[] = [
			{ big: "x".repeat(64 * 2 ** 20) },
			{ nodes: Array.from({ length: 400_000 }, (_, i) => ({ id: `n${i}`, note: "说明" })) },
		];
		for (const document of documents) {
			const events: SizeEvent[] = [];
			const sizer = new DocumentSizer({ probe: (event) => events.push(event) });
			const cleared = await sizer.clearDocument(document, "save", async () => ({
				number: 0,
				document: undefined,
			}));
			expect(cleared?.kind).toBe("reject");
			const first = events.find((event) => event.kind === "count");
			if (first?.kind !== "count") throw new Error("没有计数");
			// 第一次计数以上限为界：只读了上限那么多（加一块的余量），没有读完整份文档。
			expect(first.complete).toBe(false);
			expect(first.unitsRead).toBeLessThanOrEqual(real + 4096);
		}
	});
});
