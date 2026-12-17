// zip-entry 的异步读取（#1232）：readZipEntryAsync 是 readZipEntry 的异步版本，返回值、截断规则和抛的 ZipError
// （kind、message）必须和同步版完全一致，只是 deflate 的解压放到线程池里。
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
	MAX_ZIP_ENTRIES,
	readZipEntry,
	readZipEntryAsync,
	ZipError,
} from "../src/packages/zip-entry.js";
import { declareSize } from "./support/zip-declared-size.js";

const NAME = "entry.bin";

const archiveOf = (bytes: number, options: { level?: 0 | 6 } = {}): Uint8Array =>
	zipSync(
		{ [NAME]: new Uint8Array(bytes).fill(0x20) },
		{ mtime: new Date("2026-01-01T00:00:00Z"), ...options },
	);

/** 同步或异步读取的结果：成功给出字节，抛 ZipError 给出 kind 和 message。 */
async function outcome(read: () => Uint8Array | undefined | Promise<Uint8Array | undefined>) {
	try {
		const value = await read();
		return { ok: true as const, value };
	} catch (error) {
		if (error instanceof ZipError) {
			return { ok: false as const, kind: error.kind, message: error.message };
		}
		throw error;
	}
}

/** 同步、异步各读一次：两者结果完全一样。 */
async function both(archive: Uint8Array, maxBytes: number, maxEntries = MAX_ZIP_ENTRIES) {
	const sync = await outcome(() => readZipEntry(archive, NAME, maxBytes, maxEntries));
	const async_ = await outcome(() => readZipEntryAsync(archive, NAME, maxBytes, maxEntries));
	expect(async_).toEqual(sync);
	return sync;
}

/** 改条目头里的压缩方式（0 存储、8 deflate）。 */
function setCompression(archive: Uint8Array, method: number): Uint8Array {
	const copy = archive.slice();
	const view = new DataView(copy.buffer);
	const target = new TextEncoder().encode(NAME);
	for (let at = 0; at + 46 < copy.length; at++) {
		const local = view.getUint32(at, true) === 0x04034b50;
		const central = view.getUint32(at, true) === 0x02014b50;
		if (!local && !central) continue;
		const nameAt = at + (local ? 30 : 46);
		const nameLength = view.getUint16(at + (local ? 26 : 28), true);
		const same = nameLength === target.length && target.every((b, i) => copy[nameAt + i] === b);
		if (same) view.setUint16(at + (local ? 8 : 10), method, true);
	}
	return copy;
}

/** 把条目数据区改成全 0xff（损坏的 deflate 数据）。 */
function corrupt(archive: Uint8Array): Uint8Array {
	const copy = archive.slice();
	const view = new DataView(copy.buffer);
	const nameLength = view.getUint16(26, true);
	const extraLength = view.getUint16(28, true);
	const start = 30 + nameLength + extraLength;
	for (let i = start; i < start + 8 && i < copy.length; i++) copy[i] = 0xff;
	return copy;
}

describe("readZipEntryAsync 与 readZipEntry 一致", () => {
	it("正常的 deflate 条目：两者返回相同的字节", async () => {
		const archive = archiveOf(10_000);
		const sync = readZipEntry(archive, NAME, 1_000_000);
		const asyncBytes = await readZipEntryAsync(archive, NAME, 1_000_000);
		expect(sync).toHaveLength(10_000);
		expect(asyncBytes).toEqual(sync);
	});

	it("存储的条目（不压缩）也一样", async () => {
		const archive = zipSync(
			{ "sfly-package.json": new Uint8Array([1, 2, 3]), [NAME]: new Uint8Array(100).fill(7) },
			{ mtime: new Date("2026-01-01T00:00:00Z"), level: 0 },
		);
		for (const name of ["sfly-package.json", NAME]) {
			const sync = readZipEntry(archive, name, 1024);
			const asyncBytes = await readZipEntryAsync(archive, name, 1024);
			expect(asyncBytes).toEqual(sync);
		}
	});

	it("没有这个条目：两者都返回 undefined", async () => {
		const archive = archiveOf(10);
		expect(readZipEntry(archive, "missing.bin", 1024)).toBeUndefined();
		expect(await readZipEntryAsync(archive, "missing.bin", 1024)).toBeUndefined();
	});

	it("解压后恰好等于上限：成功；多一个字节：too_large", async () => {
		const atLimit = archiveOf(4096);
		const ok = await both(atLimit, 4096);
		expect(ok).toMatchObject({ ok: true });
		if (ok.ok) expect(ok.value).toHaveLength(4096);

		// 条目头如实写 4097：在解压前就按自报大小拒绝。
		const declaredOver = await both(archiveOf(4097), 4096);
		expect(declaredOver).toMatchObject({ ok: false, kind: "too_large" });
	});

	it("条目头自报的大小不超过上限、实际解压超过上限：too_large（解压到上限就停）", async () => {
		const lying = declareSize(archiveOf(4097), NAME, 4096);
		const result = await both(lying, 4096);
		expect(result).toMatchObject({ ok: false, kind: "too_large" });
		expect(result.ok ? "" : result.message).toContain("解压后超过");
	});

	it("实际解压出来的字节数和条目头自报的不一致（自报小了、自报大了都是 invalid）", async () => {
		const smaller = declareSize(archiveOf(1000), NAME, 100);
		expect(await both(smaller, 10_000)).toMatchObject({ ok: false, kind: "invalid" });
		const larger = declareSize(archiveOf(1000), NAME, 2000);
		expect(await both(larger, 10_000)).toMatchObject({ ok: false, kind: "invalid" });
	});

	it("存储的条目自报大小和实际不一致：invalid", async () => {
		const stored = declareSize(archiveOf(100, { level: 0 }), NAME, 50);
		expect(await both(stored, 10_000)).toMatchObject({ ok: false, kind: "invalid" });
	});

	it("压缩数据损坏：invalid", async () => {
		const result = await both(corrupt(archiveOf(10_000)), 1_000_000);
		expect(result).toMatchObject({ ok: false, kind: "invalid" });
	});

	it("不支持的压缩方式：invalid", async () => {
		const result = await both(setCompression(archiveOf(100), 12), 10_000);
		expect(result).toMatchObject({ ok: false, kind: "invalid" });
		expect(result.ok ? "" : result.message).toContain("压缩方式不支持");
	});

	it("条目数超过上限：too_many_entries", async () => {
		const files: Record<string, Uint8Array> = {};
		for (let i = 0; i <= MAX_ZIP_ENTRIES; i++) files[`f${i}`] = new Uint8Array(0);
		files[NAME] = new Uint8Array(10);
		const archive = zipSync(files, { mtime: new Date("2026-01-01T00:00:00Z") });
		const result = await both(archive, 10_000);
		expect(result).toMatchObject({ ok: false, kind: "too_many_entries" });
		// 上限内（把 maxEntries 放大）又能读出来，说明拒绝的是条目数。
		expect(await readZipEntryAsync(archive, NAME, 10_000, MAX_ZIP_ENTRIES + 2)).toHaveLength(10);
	});

	it("不是 zip 的字节：invalid", async () => {
		const result = await both(new Uint8Array([1, 2, 3, 4]), 10_000);
		expect(result).toMatchObject({ ok: false, kind: "invalid" });
	});
});
