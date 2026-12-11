import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { readLimited } from "../src/http/read-limited.js";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** 把 `bytes` 按 `size` 字节一块喂进流；`pulled()` 是已经交出去的块数。 */
function stream(bytes: Uint8Array, size: number, pulled?: { count: number }): Readable {
	let at = 0;
	return Readable.from(
		(function* () {
			while (at < bytes.byteLength) {
				const end = Math.min(at + size, bytes.byteLength);
				pulled && pulled.count++;
				yield Buffer.from(bytes.subarray(at, end));
				at = end;
			}
		})(),
	);
}

const sample = (length: number): Uint8Array => {
	const out = new Uint8Array(length);
	for (let i = 0; i < length; i++) out[i] = (i * 31 + 7) % 256;
	return out;
};

describe("读请求体", () => {
	it("读出全部字节，哈希就是这些字节的 SHA-256", async () => {
		for (const length of [0, 1, 7, 65_536, 65_537, 200_000]) {
			for (const chunk of [1, 4, 65_536, 1_000_000]) {
				const data = sample(length);
				const out = await readLimited(stream(data, chunk), 300_000);
				expect([...out.bytes], `长度 ${length}、每块 ${chunk}`).toEqual([...data]);
				expect(out.sha256).toBe(sha256(data));
			}
		}
	});

	it("声明了长度时内容不缺不重复，哈希照样对", async () => {
		const data = sample(100_000);
		for (const chunk of [1, 4_096, 100_000]) {
			const out = await readLimited(stream(data, chunk), 200_000, data.byteLength);
			expect([...out.bytes], `每块 ${chunk}`).toEqual([...data]);
			expect(out.sha256).toBe(sha256(data));
		}
	});

	it("声明长度超过上限：还没读就拒绝（413）", async () => {
		const pulled = { count: 0 };
		const read = readLimited(stream(sample(1_000), 10, pulled), 500, 501);
		await expect(read).rejects.toMatchObject({ code: "FST_ERR_CTP_BODY_TOO_LARGE" });
		expect(pulled.count).toBe(0);
	});

	it("实际超过上限：读到超过时拒绝（413）", async () => {
		await expect(readLimited(stream(sample(1_000), 10), 500)).rejects.toMatchObject({
			code: "FST_ERR_CTP_BODY_TOO_LARGE",
		});
	});

	it("越限和和声明的长度对不上同时成立：报越限（413），和怎么切块无关", async () => {
		const data = sample(1_000);
		for (const chunk of [1, 10, 1_000]) {
			await expect(
				readLimited(stream(data, chunk), 500, 499),
				`每块 ${chunk}`,
			).rejects.toMatchObject({ code: "FST_ERR_CTP_BODY_TOO_LARGE" });
		}
	});

	it("比声明的多、但没超过上限：报长度对不上（400）", async () => {
		await expect(readLimited(stream(sample(600), 10), 1_000, 499)).rejects.toMatchObject({
			code: "FST_ERR_CTP_INVALID_CONTENT_LENGTH",
		});
	});

	it("声明长度正好等于上限、也正好读完：通过", async () => {
		const data = sample(500);
		const out = await readLimited(stream(data, 10), 500, 500);
		expect([...out.bytes]).toEqual([...data]);
		expect(out.sha256).toBe(sha256(data));
	});

	it("读到一半被拒绝时不销毁流，剩下的字节照常流掉（413 才发得出去）", async () => {
		// 手动往里推：拒绝之后不往后推字节，流就停在那里，能看清它有没有被销毁。
		const body = new Readable({ read() {} });
		let ended = false;
		body.once("end", () => {
			ended = true;
		});
		body.push(Buffer.alloc(400, 1));
		body.push(Buffer.alloc(400, 2));
		await expect(readLimited(body, 500)).rejects.toMatchObject({
			code: "FST_ERR_CTP_BODY_TOO_LARGE",
			statusCode: 413,
		});
		expect(body.destroyed).toBe(false);
		body.push(null);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(ended).toBe(true);
	});

	it("读的时候流出错：算请求体没读完（400），不是服务器错误", async () => {
		const body = new Readable({
			read() {
				this.destroy(new Error("客户端中途断开"));
			},
		});
		await expect(readLimited(body, 1_000)).rejects.toMatchObject({ statusCode: 400 });
	});

	it("和声明的长度对不上：少了、多了都拒绝（400）", async () => {
		const data = sample(1_000);
		await expect(readLimited(stream(data, 10), 10_000, 1_001)).rejects.toMatchObject({
			code: "FST_ERR_CTP_INVALID_CONTENT_LENGTH",
		});
		await expect(readLimited(stream(data, 10), 10_000, 999)).rejects.toMatchObject({
			code: "FST_ERR_CTP_INVALID_CONTENT_LENGTH",
		});
	});
});
