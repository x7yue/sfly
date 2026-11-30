// 待批准的「发布正式版本」的归档（#496，`src/pending-operations/archives.ts`）和上传路由读请求体（`readLimited`）：
// 大小上限和长度核对与框架自带的解析一样（413、400），超过上限的不留临时文件；清理只删没有对应操作的、过了宽限期的文件。
import { createHash } from "node:crypto";
import { readdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { readLimited } from "../src/http/packages-routes.js";
import { PendingArchives, SpooledArchive } from "../src/pending-operations/archives.js";
import { makeTempDir } from "./support/temp-dir.js";

const bytes = (n: number) => Buffer.alloc(n, 7);
const chunks = (...parts: Buffer[]) => Readable.from(parts);
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

describe("待批准的归档：按流写进数据目录", () => {
	it("边写边算 sha256 和大小；登记之后是 <操作 ID>.sflypkg，重新算一遍和写的时候一样", async () => {
		const archives = new PendingArchives(await makeTempDir("sfly-pending-archives-"));
		const data = Buffer.concat([bytes(10), bytes(20)]);
		const spooled = await archives.spool(chunks(bytes(10), bytes(20)), 100, 30);
		expect(spooled).toBeInstanceOf(SpooledArchive);
		expect(spooled).toMatchObject({ sha256: sha256(data), size: 30 });
		const id = "7b0f3a52-6f0e-4c1a-9a51-2d8e6c4b1f90";
		await archives.keep(spooled, id);
		expect(await readdir(archives.dir)).toEqual([`${id}.sflypkg`]);
		expect(await archives.digest(id)).toEqual({ sha256: sha256(data), size: 30 });
		expect(await readFile(archives.path(id))).toEqual(data);
		await archives.remove(id);
		expect(await archives.digest(id)).toBeUndefined();
	});

	it("超过上限：413，不留临时文件；声明的长度超过上限的不读就拒绝；读完和声明的长度对不上 400", async () => {
		const archives = new PendingArchives(await makeTempDir("sfly-pending-archives-"));
		await expect(archives.spool(chunks(bytes(60), bytes(60)), 100)).rejects.toMatchObject({
			statusCode: 413,
			code: "FST_ERR_CTP_BODY_TOO_LARGE",
		});
		await expect(archives.spool(chunks(bytes(1)), 100, 101)).rejects.toMatchObject({
			statusCode: 413,
		});
		await expect(archives.spool(chunks(bytes(10)), 100, 11)).rejects.toMatchObject({
			statusCode: 400,
			code: "FST_ERR_CTP_INVALID_CONTENT_LENGTH",
		});
		expect(await readdir(archives.dir)).toEqual([]);
	});

	it("清理：没有对应的待批准、执行中的操作的 <ID>.sflypkg 和写到一半的 .part 删掉；还要的、刚改过的、不认识的名字不动", async () => {
		const archives = new PendingArchives(await makeTempDir("sfly-pending-archives-"));
		const now = new Date("2026-11-30T12:00:00Z");
		const old = new Date(now.getTime() - 2 * 60 * 60 * 1000);
		const recent = new Date(now.getTime() - 60 * 1000);
		const active = "11111111-1111-4111-8111-111111111111";
		const done = "22222222-2222-4222-8222-222222222222";
		const young = "33333333-3333-4333-8333-333333333333";
		// 一个写好却没登记的临时文件（.part），早就没人管了。
		const orphan = await archives.spool(chunks(bytes(1)), 10);
		await utimes(orphan.file, old, old);
		for (const [name, at] of [
			[`${active}.sflypkg`, old],
			[`${done}.sflypkg`, old],
			[`${young}.sflypkg`, recent],
			["README", old],
		] as const) {
			await writeFile(join(archives.dir, name), "x");
			await utimes(join(archives.dir, name), at, at);
		}
		const asked: string[][] = [];
		const removed = await archives.sweep(async (ids) => {
			asked.push([...ids].sort());
			return new Set([active]);
		}, now);
		expect(removed).toBe(2);
		expect((await readdir(archives.dir)).sort()).toEqual(
			[`${active}.sflypkg`, `${young}.sflypkg`, "README"].sort(),
		);
		// 只问过了宽限期的那些 ID。
		expect(asked).toEqual([[active, done].sort()]);
	});

	it("目录还没有时清理什么也不做", async () => {
		const archives = new PendingArchives(join(await makeTempDir("sfly-pending-archives-"), "none"));
		expect(await archives.sweep(async () => new Set(), new Date())).toBe(0);
	});
});

describe("上传路由读请求体（readLimited）：和框架自带的一样", () => {
	it("在上限之内照常读出；超过上限 413；声明的长度超过上限 413；对不上 400", async () => {
		expect(await readLimited(chunks(bytes(3), bytes(4)), 10, 7)).toEqual(bytes(7));
		await expect(readLimited(chunks(bytes(6), bytes(6)), 10)).rejects.toMatchObject({
			statusCode: 413,
		});
		await expect(readLimited(chunks(bytes(1)), 10, 11)).rejects.toMatchObject({
			statusCode: 413,
		});
		await expect(readLimited(chunks(bytes(2)), 10, 3)).rejects.toMatchObject({
			statusCode: 400,
		});
	});
});
