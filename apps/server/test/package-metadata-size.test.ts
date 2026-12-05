import { spawnSync } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync, strToU8, zipSync } from "fflate";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { MAX_METADATA_BYTES } from "../src/packages/package-repository.js";
import {
	countZipEntries,
	MAX_ZIP_ENTRIES,
	readZipEntry,
	ZipError,
} from "../src/packages/zip-entry.js";
import { packageArchive, packageMetadata, publishInit } from "./support/package-archive.js";
import { makeTempDir } from "./support/temp-dir.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const WHEEL = { "demo_checks-1.2.0-py3-none-any.whl": strToU8("sample wheel") };
const METADATA = "sfly-package.json";
const MIB = 1024 * 1024;

const paddedMetadata = (bytes: number): Uint8Array => {
	const text = strToU8(JSON.stringify(packageMetadata()));
	const padded = new Uint8Array(bytes).fill(0x20);
	padded.set(text);
	return padded;
};

const archiveWith = (metadata: Uint8Array): Uint8Array =>
	zipSync({ [METADATA]: metadata, ...WHEEL }, { mtime: new Date("2026-01-01T00:00:00Z") });

const u32 = (view: DataView, at: number) => view.getUint32(at, true);

function declareSize(archive: Uint8Array, name: string, size: number): Uint8Array {
	const copy = archive.slice();
	const view = new DataView(copy.buffer);
	const target = strToU8(name);
	for (let at = 0; at + 46 < copy.length; at++) {
		const local = u32(view, at) === 0x04034b50;
		const central = u32(view, at) === 0x02014b50;
		if (!local && !central) continue;
		const nameAt = at + (local ? 30 : 46);
		const nameLength = view.getUint16(at + (local ? 26 : 28), true);
		const same =
			nameLength === target.length && target.every((byte, i) => copy[nameAt + i] === byte);
		if (same) view.setUint32(at + (local ? 22 : 24), size, true);
	}
	return copy;
}

const withFillers = (count: number): Uint8Array => {
	const files: Record<string, Uint8Array> = { [METADATA]: paddedMetadata(1024), ...WHEEL };
	for (let i = Object.keys(files).length; i < count; i++) files[`f${i}`] = new Uint8Array(0);
	return zipSync(files, { mtime: new Date("2026-01-01T00:00:00Z") });
};

const directoryOnly = (
	count: number,
	declared: number,
	fields: { high?: number; size?: bigint; offset?: bigint } = {},
): Uint8Array => {
	const records = Buffer.alloc(count * 46);
	for (let i = 0; i < count; i++) records.writeUInt32LE(0x02014b50, i * 46);
	const zip64 = Buffer.alloc(56);
	zip64.writeUInt32LE(0x06064b50, 0);
	zip64.writeBigUInt64LE(44n, 4);
	zip64.writeBigUInt64LE(BigInt(declared), 24);
	zip64.writeBigUInt64LE(BigInt(declared) + (BigInt(fields.high ?? 0) << 32n), 32);
	zip64.writeBigUInt64LE(fields.size ?? BigInt(records.length), 40);
	zip64.writeBigUInt64LE(fields.offset ?? 0n, 48);
	const locator = Buffer.alloc(20);
	locator.writeUInt32LE(0x07064b50, 0);
	locator.writeBigUInt64LE(BigInt(records.length), 8);
	locator.writeUInt32LE(1, 16);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(0xffff, 8);
	end.writeUInt16LE(0xffff, 10);
	end.writeUInt32LE(0xffffffff, 12);
	end.writeUInt32LE(0xffffffff, 16);
	return Buffer.concat([records, zip64, locator, end]);
};

const expanded = (bytes: number): Uint8Array => archiveWith(new Uint8Array(bytes));

describe("节点包元信息的解压后大小", () => {
	describe("读条目", () => {
		it("恰好等于上限的条目读得出来，多一个字节的被拒", () => {
			const atLimit = readZipEntry(
				archiveWith(paddedMetadata(MAX_METADATA_BYTES)),
				METADATA,
				MAX_METADATA_BYTES,
			);
			expect(atLimit?.length).toBe(MAX_METADATA_BYTES);
			expect(() =>
				readZipEntry(
					archiveWith(paddedMetadata(MAX_METADATA_BYTES + 1)),
					METADATA,
					MAX_METADATA_BYTES,
				),
			).toThrow(expect.objectContaining({ kind: "too_large" }));
		});

		it("条目头里自报的大小比实际大很多：不按它分配，直接拒绝", () => {
			const lying = declareSize(archiveWith(paddedMetadata(1024)), METADATA, 0xfffffff0);
			expect(() => readZipEntry(lying, METADATA, MAX_METADATA_BYTES)).toThrow(
				expect.objectContaining({ kind: "too_large" }),
			);
		});

		it("条目头里自报的大小比实际小：按实际解压出来的字节数拒绝", () => {
			const lying = declareSize(expanded(64 * MIB), METADATA, 1024);
			expect(() => readZipEntry(lying, METADATA, MAX_METADATA_BYTES)).toThrow(ZipError);
		});

		it("条目头里自报的大小和实际差一个字节也拒绝", () => {
			const lying = declareSize(archiveWith(paddedMetadata(1024)), METADATA, 1023);
			expect(() => readZipEntry(lying, METADATA, MAX_METADATA_BYTES)).toThrow(
				expect.objectContaining({ kind: "invalid" }),
			);
		});

		it("条目数恰好等于上限的归档读得出来，多一条的被拒", () => {
			const atLimit = withFillers(MAX_ZIP_ENTRIES);
			expect(readZipEntry(atLimit, METADATA, MAX_METADATA_BYTES)?.length).toBe(1024);
			expect(countZipEntries(atLimit, (name) => name.endsWith(".whl"))).toBe(1);
			const over = withFillers(MAX_ZIP_ENTRIES + 1);
			expect(() => readZipEntry(over, METADATA, MAX_METADATA_BYTES)).toThrow(
				expect.objectContaining({ kind: "too_many_entries" }),
			);
			expect(() => countZipEntries(over, () => true)).toThrow(
				expect.objectContaining({ kind: "too_many_entries" }),
			);
		});

		it("结束记录自报的条目数超过上限：不看目录就拒绝", () => {
			const declared = withFillers(2).slice();
			const end = declared.length - 22;
			new DataView(declared.buffer).setUint16(end + 8, 0xffff, true);
			expect(() => readZipEntry(declared, METADATA, MAX_METADATA_BYTES)).toThrow(
				expect.objectContaining({ kind: "too_many_entries" }),
			);
			const empty = directoryOnly(0, 0xfffffff0);
			expect(() => countZipEntries(empty, () => true)).toThrow(
				expect.objectContaining({ kind: "too_many_entries" }),
			);
		});

		it("zip64 结束记录里 8 字节字段的高 32 位非 0：不按低位放行", () => {
			expect(countZipEntries(directoryOnly(2, 2), () => true)).toBe(2);
			expect(() => countZipEntries(directoryOnly(2, 2, { high: 1 }), () => true)).toThrow(
				expect.objectContaining({ kind: "too_many_entries" }),
			);
			expect(() => readZipEntry(directoryOnly(2, 2, { high: 1 }), METADATA, 1024)).toThrow(
				expect.objectContaining({ kind: "too_many_entries" }),
			);
			for (const fields of [{ size: 1n << 32n }, { offset: 1n << 32n }]) {
				expect(() => countZipEntries(directoryOnly(2, 2, fields), () => true)).toThrow(
					expect.objectContaining({ kind: "invalid" }),
				);
			}
		});

		it("没有这个条目时返回 undefined，列出的条目名和压缩方式照实", () => {
			const archive = archiveWith(paddedMetadata(1024));
			expect(readZipEntry(archive, "missing.json", MAX_METADATA_BYTES)).toBeUndefined();
			expect(countZipEntries(archive, () => true)).toBe(2);
			expect(countZipEntries(archive, (name) => name.endsWith(".whl"))).toBe(1);
		});
	});

	describe("发布", () => {
		let cp: TestControlPlane | undefined;
		afterEach(async () => {
			await cp?.close();
			cp = undefined;
		});

		const publish = async (archive: Uint8Array) => {
			cp ??= await startTestControlPlane();
			return cp.fetch("/projects/default/packages", publishInit(archive));
		};

		it("元信息解压后恰好等于上限的包正常发布", async () => {
			expect((await publish(archiveWith(paddedMetadata(MAX_METADATA_BYTES)))).status).toBe(201);
		});

		it("元信息解压后超过上限的包不能发布", async () => {
			const res = await publish(archiveWith(paddedMetadata(MAX_METADATA_BYTES + 1)));
			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({
				error: { code: "invalid_package", message: expect.stringContaining(METADATA) },
			});
		});

		it("解压后远大于上限的包不能发布", async () => {
			const archive = expanded(256 * MIB);
			expect(archive.length).toBeLessThan(2 * MIB);
			const res = await publish(archive);
			expect(res.status).toBe(400);
			expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
				"invalid_package",
			);
		});

		it("条目头里自报的大小作假的包不能发布", async () => {
			for (const size of [0xfffffff0, 1024]) {
				const res = await publish(declareSize(expanded(64 * MIB), METADATA, size));
				expect(res.status).toBe(400);
				expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
					"invalid_package",
				);
			}
		});

		it("条目数超过上限的包不能发布", async () => {
			const res = await publish(withFillers(MAX_ZIP_ENTRIES + 1));
			expect(res.status).toBe(400);
			expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
				"invalid_package",
			);
		});

		it("上面这些被拒之后，正常的包还能发布", async () => {
			expect((await publish(packageArchive())).status).toBe(201);
		});
	});

	describe("子进程里读", () => {
		let dir: string;
		beforeAll(async () => {
			dir = await makeTempDir("sfly-zip-");
		});
		afterAll(async () => {
			await rm(dir, { recursive: true, force: true });
		});

		const run = async (label: string, archive: Uint8Array) => {
			const path = join(dir, `${label}.zip`);
			await writeFile(path, archive);
			const child = spawnSync(
				process.execPath,
				[
					"--max-old-space-size=64",
					join(import.meta.dirname, "support/zip-entry-child.mjs"),
					path,
					METADATA,
					String(MAX_METADATA_BYTES),
				],
				{ encoding: "utf8" },
			);
			expect(child.status, child.stderr).toBe(0);
			return JSON.parse(child.stdout) as { outcome: string; maxRssKb: number; rssBeforeKb: number };
		};

		it("解压后远大于上限的条目被拒，进程内存没有明显上涨", async () => {
			const base = await run("base", archiveWith(paddedMetadata(1024)));
			expect(base.outcome).toBe("read:1024");
			const budgetKb = 64 * 1024;

			const bomb = await run("bomb", expanded(1024 * MIB));
			expect(bomb.outcome).toBe("rejected:too_large");
			expect(bomb.maxRssKb - base.maxRssKb).toBeLessThan(budgetKb);

			const lyingLow = await run("low", declareSize(expanded(256 * MIB), METADATA, 1024));
			expect(lyingLow.outcome.startsWith("rejected:")).toBe(true);
			expect(lyingLow.maxRssKb - base.maxRssKb).toBeLessThan(budgetKb);

			const lyingHigh = await run(
				"high",
				declareSize(archiveWith(paddedMetadata(1024)), METADATA, 0xfffffff0),
			);
			expect(lyingHigh.outcome).toBe("rejected:too_large");
			expect(lyingHigh.maxRssKb - base.maxRssKb).toBeLessThan(budgetKb);
		});

		it("中央目录的条目数很多：在建对象之前就拒绝，进程内存不随条目数增长", async () => {
			const many = await run("many", directoryOnly(2_000_000, 2_000_000));
			expect(many.outcome).toBe("rejected:too_many_entries");
			expect(many.maxRssKb - many.rssBeforeKb).toBeLessThan(32 * 1024);

			const declared = await run("declared", directoryOnly(0, 0xfffffff0));
			expect(declared.outcome).toBe("rejected:too_many_entries");
			expect(declared.maxRssKb - declared.rssBeforeKb).toBeLessThan(32 * 1024);
		});
	});
});

void deflateSync;
