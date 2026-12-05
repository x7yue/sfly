import { create, toBinary } from "@bufbuild/protobuf";
import { ServerMessageSchema } from "@sfly/proto";
import { MAX_SERVER_MESSAGE_BYTES, TASK_TOKEN_LENGTH, UTF8_CHUNK_UNITS } from "@sfly/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AssignFields, assignWireBytes, maxWireBody } from "../src/engine/assign-size.js";

const LIMIT = MAX_SERVER_MESSAGE_BYTES;
const BODY = maxWireBody(LIMIT);
/** 单个字段的码元数不超过这个数就不会被「码元数超过额度」直接判掉，要按字节数读。 */
const ROOM = BODY - 2;
/** 字节数相对额度的容差。 */
const SLACK = 3 * (UTF8_CHUNK_UNITS + 1);
const utf8 = new TextEncoder();

const encoded = (assign: AssignFields, tokenBytes = TASK_TOKEN_LENGTH): number => {
	const message = create(ServerMessageSchema, {
		body: { case: "assign", value: { ...assign, taskToken: "t".repeat(tokenBytes) } },
	});
	return toBinary(ServerMessageSchema, message).byteLength;
};

describe("派发前数消息大小：读过的码元数有上界，和旁路记录的一致", () => {
	afterEach(() => vi.restoreAllMocks());

	/** 数一遍，同时旁路记录 `Buffer.byteLength` 实际读过的每一段的长度（不信被测代码自己报的数）。 */
	const counted = (assign: AssignFields, limit = LIMIT) => {
		const spy = vi.spyOn(Buffer, "byteLength");
		const result = assignWireBytes(assign, 0, limit);
		const reads = spy.mock.calls.map((call) => utf8.encode(call[0] as string).byteLength);
		const readBytes = reads.reduce((a, b) => a + b, 0);
		const readUnits = spy.mock.calls.reduce((a, call) => a + (call[0] as string).length, 0);
		spy.mockRestore();
		return { result, reads, readBytes, readUnits };
	};

	const expectBounded = (run: ReturnType<typeof counted>, body = BODY) => {
		expect(run.result.overflow).toBe(true);
		expect(run.result.bytes).toBe(LIMIT + 1);
		expect(run.readBytes).toBeLessThanOrEqual(body + SLACK);
		expect(run.result.scannedUnits).toBe(run.readUnits);
		expect(run.readUnits).toBeLessThanOrEqual(body);
	};

	it("汉字：码元数等于剩余额度（真实字节数是三倍），读过的码元数不超过额度", () => {
		const run = counted({ inputsJson: "汉".repeat(ROOM) });
		expectBounded(run);
		expect(run.readBytes).toBeGreaterThan(BODY);
		expect(run.readUnits).toBeLessThan(BODY / 3 + UTF8_CHUNK_UNITS + 1);
	});

	it("表情：代理对组成、码元数等于剩余额度（真实字节数是两倍）", () => {
		const text = "😀".repeat(Math.floor(ROOM / 2)) + (ROOM % 2 === 1 ? "a" : "");
		expect(text.length).toBe(ROOM);
		const run = counted({ inputsJson: text });
		expectBounded(run);
		expect(run.readUnits).toBeLessThan(BODY / 2 + UTF8_CHUNK_UNITS + 2);
	});

	it("孤立代理项：码元数等于剩余额度，每个按三字节算", () => {
		const run = counted({ inputsJson: "\ud800".repeat(ROOM) });
		expectBounded(run);
		expect(run.readUnits).toBeLessThan(BODY / 3 + UTF8_CHUNK_UNITS + 1);
	});

	it("汉字：字节数刚好等于额度的放行，多一个字符的拒绝", () => {
		const fits = Math.floor((BODY - 5) / 3);
		const ok = counted({ inputsJson: "汉".repeat(fits) });
		expect(ok.result.overflow).toBe(false);
		expect(ok.result.bytes).toBe(encoded({ inputsJson: "汉".repeat(fits) }, 0));
		expect(ok.readBytes).toBeLessThanOrEqual(BODY);
		const over = counted({ inputsJson: "汉".repeat(fits + 1) });
		expectBounded(over);
	});

	it("表情：字节数刚好放得下的放行，多一个表情的拒绝", () => {
		const fits = Math.floor((BODY - 5) / 4);
		const ok = counted({ inputsJson: "😀".repeat(fits) });
		expect(ok.result.overflow).toBe(false);
		expect(ok.readBytes).toBeLessThanOrEqual(BODY);
		expectBounded(counted({ inputsJson: "😀".repeat(fits + 1) }));
	});

	it("第二个字段：额度被前面的字段占掉一部分，这一项读到的码元数不超过剩余额度，后面的字段不再读", () => {
		const half = Math.floor(BODY / 2);
		const remaining = BODY - (1 + 4 + half);
		const tail = "x".repeat(10);
		const run = counted({
			package: "a".repeat(half),
			inputsJson: "汉".repeat(remaining),
			packageUrl: tail,
		});
		expectBounded(run);
		expect(run.reads).not.toContain(tail.length);
		expect(run.readUnits - half).toBeLessThanOrEqual(remaining);
	});

	it("代理对和孤立代理项的位置不同，数得和真实编码一样", () => {
		for (const pad of [UTF8_CHUNK_UNITS - 2, UTF8_CHUNK_UNITS - 1, UTF8_CHUNK_UNITS]) {
			for (const tailText of ["😀", "\ud83d", "\ude00", "😀😀", "x"]) {
				const text = `${"a".repeat(pad)}${tailText}${"汉".repeat(3)}`;
				const result = assignWireBytes({ inputsJson: text }, 0);
				expect(result.overflow).toBe(false);
				expect(result.bytes).toBe(encoded({ inputsJson: text }, 0));
			}
		}
	});

	it("汉字：码元数远不到额度、字节数刚超过额度：只读码元数那么多，不会读到额度那么多", () => {
		const length = Math.ceil(BODY / 3) + 1;
		const run = counted({ inputsJson: "汉".repeat(length) });
		expectBounded(run);
		expect(run.readUnits).toBeLessThanOrEqual(length);
		expect(run.readUnits).toBeLessThan(BODY / 2);
	});

	it("连续几个超限的字段：读过的码元数是各字段之和，仍和旁路记录一致", () => {
		const run = counted({ package: "a".repeat(100), inputsJson: "汉".repeat(ROOM - 200) });
		expect(run.result.overflow).toBe(true);
		expect(run.result.scannedUnits).toBe(run.readUnits);
		expect(run.readUnits).toBeGreaterThan(100);
		expect(run.readUnits).toBeLessThanOrEqual(BODY);
	});

	it("纯 ASCII 恰好放得下：放行，记账值是精确字节数", () => {
		const text = "a".repeat(BODY - 5);
		const result = assignWireBytes({ inputsJson: text }, 0);
		expect(result.overflow).toBe(false);
		expect(result.bytes).toBe(LIMIT);
		expect(result.bytes).toBe(
			toBinary(
				ServerMessageSchema,
				create(ServerMessageSchema, { body: { case: "assign", value: { inputsJson: text } } }),
			).byteLength,
		);
	});

	it("纯 ASCII 多一个字节：码元数超过剩余额度，一个字节也不读，记账值是额度加一", () => {
		const run = counted({ inputsJson: "a".repeat(BODY + 1) });
		expect(run.result.overflow).toBe(true);
		expect(run.reads).toEqual([]);
		expect(run.result.scannedUnits).toBe(0);
		expect(run.readUnits).toBe(0);
		expect(run.result.bytes).toBe(LIMIT + 1);
	});

	it("纯 ASCII 码元数不超过剩余额度、加上标签和长度前缀超限：记账值是额度加一", () => {
		const run = counted({ inputsJson: "a".repeat(BODY - 4) });
		expectBounded(run);
	});

	it("小额度下同样：额度里放得下的放行，多一个字节的拒绝", () => {
		const limit = 1000;
		const body = maxWireBody(limit);
		const fits = assignWireBytes({ inputsJson: "a".repeat(body - 3) }, 0, limit);
		expect(fits.overflow).toBe(false);
		expect(fits.bytes).toBe(limit);
		const over = assignWireBytes({ inputsJson: "a".repeat(body - 2) }, 0, limit);
		expect(over.overflow).toBe(true);
		expect(over.bytes).toBe(limit + 1);
	});

	it("小额度下多字节字符：读过的码元数同样不超过额度", () => {
		const limit = 20_000;
		const body = maxWireBody(limit);
		for (const unit of ["汉", "😀", "\ud800"]) {
			const run = counted({ inputsJson: unit.repeat(body) }, limit);
			expect(run.result.overflow).toBe(true);
			expect(run.readBytes).toBeLessThanOrEqual(body + SLACK);
			expect(run.result.scannedUnits).toBe(run.readUnits);
			expect(run.readUnits).toBeLessThanOrEqual(body);
		}
	});
});

describe("派发前数的大小和真实编码逐字节相等", () => {
	const samples: AssignFields[] = [
		{},
		{ taskId: "t", attempt: 1 },
		{
			taskId: "任务-1",
			attempt: 300,
			package: "清洗",
			packageVersion: "1.2.3",
			node: "node",
			inputsJson: JSON.stringify({ a: "汉字😀", b: [1, 2, 3] }),
			timeoutSeconds: 3600,
			runId: "run",
			nodeId: "n1",
			packageSha256: "a".repeat(64),
			packageUrl: "http://host/p",
			artifactUploadUrl: "http://host/a/",
			artifactLimitBytes: 5_000_000_000n,
			referencedAgents: [
				{
					name: "甲",
					address: "10.0.0.1",
					port: 8080,
					unavailableReason: "",
					ticket: "x".repeat(40),
				},
				{ name: "", address: "", port: 0, unavailableReason: "离线", ticket: "" },
				{},
			],
			referencedFeishuBots: ["bot", "", "机器人"],
		},
		{ inputsJson: "x".repeat(20_000), referencedAgents: [{ ticket: "y".repeat(16_384) }] },
		{ timeoutSeconds: 0xffff_ffff, artifactLimitBytes: 0n, referencedFeishuBots: [""] },
	];

	for (const [index, sample] of samples.entries()) {
		it(`样例 ${index + 1}`, () => {
			const counted = assignWireBytes(sample, TASK_TOKEN_LENGTH);
			expect(counted.overflow).toBe(false);
			expect(counted.bytes).toBe(encoded(sample));
		});
	}
});
