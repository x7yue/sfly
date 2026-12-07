import { spawnSync } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { constants, deflateRawSync } from "node:zlib";
import { deflateSync, strToU8, zipSync } from "fflate";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { MAX_METADATA_BYTES } from "../src/packages/package-repository.js";
import { countZipEntries, MAX_ZIP_ENTRIES, readZipEntry } from "../src/packages/zip-entry.js";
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

/** 手工拼一个只有一个条目的归档：压缩数据和条目头里自报的原始大小都由调用方给。 */
const rawArchive = (compressed: Uint8Array, claimed: number): Uint8Array => {
	const name = Buffer.from(METADATA);
	const local = Buffer.alloc(30 + name.length);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(20, 4);
	local.writeUInt16LE(8, 8);
	local.writeUInt32LE(compressed.length, 18);
	local.writeUInt32LE(claimed, 22);
	local.writeUInt16LE(name.length, 26);
	name.copy(local, 30);
	const central = Buffer.alloc(46 + name.length);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(20, 4);
	central.writeUInt16LE(20, 6);
	central.writeUInt16LE(8, 10);
	central.writeUInt32LE(compressed.length, 20);
	central.writeUInt32LE(claimed, 24);
	central.writeUInt16LE(name.length, 28);
	name.copy(central, 46);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(1, 8);
	end.writeUInt16LE(1, 10);
	end.writeUInt32LE(central.length, 12);
	end.writeUInt32LE(local.length + compressed.length, 16);
	return new Uint8Array(Buffer.concat([local, compressed, central, end]));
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
			expect(() => readZipEntry(lying, METADATA, MAX_METADATA_BYTES)).toThrow(
				expect.objectContaining({ kind: "invalid" }),
			);
		});

		it("条目头里自报的大小和实际差一个字节也拒绝", () => {
			const lying = declareSize(archiveWith(paddedMetadata(1024)), METADATA, 1023);
			expect(() => readZipEntry(lying, METADATA, MAX_METADATA_BYTES)).toThrow(
				expect.objectContaining({ kind: "invalid" }),
			);
		});

		it("条目头里写的大小恰好等于上限、实际解出来更多：按超过上限拒绝", () => {
			const lying = declareSize(
				archiveWith(paddedMetadata(MAX_METADATA_BYTES + 1)),
				METADATA,
				MAX_METADATA_BYTES,
			);
			expect(() => readZipEntry(lying, METADATA, MAX_METADATA_BYTES)).toThrow(
				expect.objectContaining({ kind: "too_large" }),
			);
		});

		it("实际解出来比条目头里写的多、但没超过上限：按大小不一致拒绝", () => {
			const lying = declareSize(archiveWith(paddedMetadata(10 * 1024)), METADATA, 1024);
			expect(() => readZipEntry(lying, METADATA, MAX_METADATA_BYTES)).toThrow(
				expect.objectContaining({ kind: "invalid", message: expect.stringContaining("不一致") }),
			);
		});

		it("实际解出来比条目头里写的少：按大小不一致拒绝", () => {
			const lying = declareSize(archiveWith(paddedMetadata(1024)), METADATA, 2048);
			expect(() => readZipEntry(lying, METADATA, MAX_METADATA_BYTES)).toThrow(
				expect.objectContaining({ kind: "invalid", message: expect.stringContaining("不一致") }),
			);
		});

		it("压缩数据被截断，或没有结束块：按数据不完整拒绝", () => {
			const text = Buffer.from("sfly ".repeat(2000));
			const whole = deflateRawSync(text);
			const truncated = whole.subarray(0, whole.length - 3);
			const unfinished = deflateRawSync(text, { finishFlush: constants.Z_SYNC_FLUSH });
			for (const data of [truncated, unfinished]) {
				expect(() =>
					readZipEntry(rawArchive(data, text.length), METADATA, MAX_METADATA_BYTES),
				).toThrow(
					expect.objectContaining({ kind: "invalid", message: expect.stringContaining("不完整") }),
				);
			}
		});

		it("压缩数据本身损坏：按数据损坏拒绝", () => {
			const text = Buffer.from("sfly ".repeat(2000));
			const broken = Buffer.from(deflateRawSync(text));
			const flip = (at: number, mask: number) => broken.writeUInt8(broken.readUInt8(at) ^ mask, at);
			flip(2, 0x55);
			flip(Math.floor(broken.length / 2), 0xff);
			expect(() =>
				readZipEntry(rawArchive(broken, text.length), METADATA, MAX_METADATA_BYTES),
			).toThrow(
				expect.objectContaining({ kind: "invalid", message: expect.stringContaining("损坏") }),
			);
		});

		it("压缩流结束之后多出来的字节被忽略，解出的内容仍须和条目头里写的大小一致", () => {
			const text = Buffer.from("sfly ".repeat(2000));
			const stream = deflateRawSync(text);
			const second = deflateRawSync(Buffer.from("more"));
			for (const trailing of [Buffer.alloc(5), Buffer.alloc(100, 0xa5), second]) {
				const archive = rawArchive(Buffer.concat([stream, trailing]), text.length);
				const read = readZipEntry(archive, METADATA, MAX_METADATA_BYTES);
				expect(Buffer.from(read ?? []).equals(text)).toBe(true);
			}
			const both = rawArchive(Buffer.concat([stream, second]), text.length + 4);
			expect(() => readZipEntry(both, METADATA, MAX_METADATA_BYTES)).toThrow(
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
			return JSON.parse(child.stdout) as { outcome: string; growthKb: number };
		};

		it("解压后远大于上限的条目被拒，进程内存没有明显上涨", async () => {
			const budgetKb = 64 * 1024;
			const huge = expanded(256 * MIB);

			const read = await run("read", archiveWith(paddedMetadata(1024)));
			expect(read.outcome).toBe("read:1024");

			const bomb = await run("bomb", huge);
			expect(bomb.outcome).toBe("rejected:too_large");
			expect(bomb.growthKb).toBeLessThan(budgetKb);

			const lyingLow = await run("low", declareSize(huge, METADATA, 1024));
			expect(lyingLow.outcome.startsWith("rejected:")).toBe(true);
			expect(lyingLow.growthKb).toBeLessThan(budgetKb);

			const lyingHigh = await run(
				"high",
				declareSize(archiveWith(paddedMetadata(1024)), METADATA, 0xfffffff0),
			);
			expect(lyingHigh.outcome).toBe("rejected:too_large");
			expect(lyingHigh.growthKb).toBeLessThan(budgetKb);
		}, 60_000);

		it("中央目录的条目数很多：在建对象之前就拒绝，进程内存不随条目数增长", async () => {
			const many = await run("many", directoryOnly(2_000_000, 2_000_000));
			expect(many.outcome).toBe("rejected:too_many_entries");
			expect(many.growthKb).toBeLessThan(32 * 1024);

			const declared = await run("declared", directoryOnly(0, 0xfffffff0));
			expect(declared.outcome).toBe("rejected:too_many_entries");
			expect(declared.growthKb).toBeLessThan(32 * 1024);
		});
	});
});

void deflateSync;
