// sfly-std 索引的字节缓存与异步解压（#1232）：解压后的 wheel 字节按归档 sha256 缓存（LRU，总字节有上限），
// 第二次 read 不再读文件、不再解压；缓存被挤出去的归档再读时重新读归档；同一归档的并发请求只读一次、解压一次；
// 失败结论照旧缓存。文件读取和 inflateRaw 用计数器数清楚。
import { createHash } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PackageRepository } from "../src/packages/package-repository.js";
import { createStdIndex, MAX_CACHED_WHEEL_BYTES } from "../src/packages/std-index.js";
import { packageArchive, packageMetadata } from "./support/package-archive.js";
import { makeTempDir } from "./support/temp-dir.js";

const counters = vi.hoisted(() => ({ readFile: 0, inflate: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		readFile: (...args: Parameters<typeof actual.readFile>) => {
			counters.readFile++;
			return actual.readFile(...args);
		},
	};
});

vi.mock("node:zlib", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:zlib")>();
	return {
		...actual,
		inflateRaw: ((
			data: Parameters<typeof actual.inflateRaw>[0],
			options: Parameters<typeof actual.inflateRaw>[1],
			callback: (error: Error | null, result: Buffer) => void,
		) => {
			counters.inflate++;
			return actual.inflateRaw(data, options, callback);
		}) as typeof actual.inflateRaw,
	};
});

const MIB = 1024 * 1024;
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const wheelName = (version: string) => `sfly_std-${version}-py3-none-any.whl`;

const archiveWith = (version: string, wheel: Uint8Array): Uint8Array =>
	packageArchive(packageMetadata({ name: "sfly-std", version, requires_python: ">=3.10" }), {
		[wheelName(version)]: wheel,
	});

interface Stored {
	version: string;
	path: string;
	sha256: string;
	size: number;
	requiresPython: string;
}

async function indexOver(dir: string, archives: Array<{ version: string; bytes: Uint8Array }>) {
	const skipped: Array<{ version: string; reason: string }> = [];
	const stored: Stored[] = [];
	for (const { version, bytes } of archives) {
		const path = join(dir, `${version}.sflypkg`);
		await writeFile(path, bytes);
		stored.push({
			version,
			path,
			sha256: sha256(bytes),
			size: bytes.length,
			requiresPython: ">=3.10",
		});
	}
	const packages = { archivesIn: async () => stored } as unknown as PackageRepository;
	const index = createStdIndex({
		packages,
		onSkipped: (version, reason) => skipped.push({ version, reason }),
	});
	return { index, skipped, stored };
}

/** 把归档里 `name` 条目的数据区前几个字节改成 0xff（损坏的 deflate 数据）。 */
function corruptEntry(archive: Uint8Array, name: string): Uint8Array {
	const copy = archive.slice();
	const view = new DataView(copy.buffer);
	const target = new TextEncoder().encode(name);
	for (let at = 0; at + 30 < copy.length; at++) {
		if (view.getUint32(at, true) !== 0x04034b50) continue;
		const nameLength = view.getUint16(at + 26, true);
		const same = nameLength === target.length && target.every((b, i) => copy[at + 30 + i] === b);
		if (!same) continue;
		const start = at + 30 + nameLength + view.getUint16(at + 28, true);
		for (let i = start; i < start + 8 && i < copy.length; i++) copy[i] = 0xff;
		break;
	}
	return copy;
}

let dir: string;
beforeEach(async () => {
	dir = await makeTempDir("sfly-std-cache-");
	counters.readFile = 0;
	counters.inflate = 0;
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("sfly-std 索引的 wheel 字节缓存", () => {
	it("同一归档第二次 read 不再读文件、不再解压，返回缓存里同一份字节", async () => {
		const wheel = new Uint8Array(64 * 1024).fill(1);
		const { index, skipped } = await indexOver(dir, [
			{ version: "0.1.0", bytes: archiveWith("0.1.0", wheel) },
		]);
		const listed = await index.wheels();
		expect(listed.map((w) => w.version)).toEqual(["0.1.0"]);
		expect(skipped).toEqual([]);
		expect(counters).toEqual({ readFile: 1, inflate: 1 });

		const first = await index.read(wheelName("0.1.0"));
		expect(first).toEqual(wheel);
		const second = await index.read(wheelName("0.1.0"));
		expect(second).toBe(first);
		expect(counters).toEqual({ readFile: 1, inflate: 1 });

		// 列表再次请求也不读文件、不解压。
		await index.wheels();
		expect(counters).toEqual({ readFile: 1, inflate: 1 });
	});

	it("不在索引里的文件名：返回 undefined，不再读文件、解压", async () => {
		const { index } = await indexOver(dir, [
			{ version: "0.1.0", bytes: archiveWith("0.1.0", strToU8("wheel")) },
		]);
		await index.wheels();
		const before = { ...counters };
		expect(await index.read(wheelName("9.9.9"))).toBeUndefined();
		expect(counters).toEqual(before);
	});

	it("并发请求同一个归档：只读一次文件、只解压一次", async () => {
		const wheel = new Uint8Array(256 * 1024).fill(2);
		const { index } = await indexOver(dir, [
			{ version: "0.1.0", bytes: archiveWith("0.1.0", wheel) },
		]);
		const [listed, a, b, c] = await Promise.all([
			index.wheels(),
			index.read(wheelName("0.1.0")),
			index.read(wheelName("0.1.0")),
			index.read(wheelName("0.1.0")),
		]);
		expect(listed.map((w) => w.version)).toEqual(["0.1.0"]);
		for (const bytes of [a, b, c]) expect(bytes).toEqual(wheel);
		expect(counters).toEqual({ readFile: 1, inflate: 1 });
	});

	it("总量超过上限时淘汰最久没用的 wheel：再读那个归档会重新读文件、重新解压", async () => {
		// 上限是两倍 MAX_WHEEL_BYTES（64 MiB）：三个 22 MiB 的 wheel 总量 66 MiB，放不下。
		const size = 22 * MIB;
		const versions = ["0.1.0", "0.2.0", "0.3.0"];
		const { index } = await indexOver(
			dir,
			versions.map((version) => ({
				version,
				bytes: archiveWith(version, new Uint8Array(size).fill(3)),
			})),
		);
		expect(MAX_CACHED_WHEEL_BYTES).toBe(64 * MIB);
		await index.wheels();
		expect(counters).toEqual({ readFile: 3, inflate: 3 });

		// 最近解压的 0.3.0 还在缓存里：读它不再读文件、解压。
		expect((await index.read(wheelName("0.3.0")))?.length).toBe(size);
		expect(counters).toEqual({ readFile: 3, inflate: 3 });

		// 最早解压的 0.1.0 被挤出去了：再读要重新读归档、解压，之后的第二次读又命中缓存。
		expect((await index.read(wheelName("0.1.0")))?.length).toBe(size);
		expect(counters).toEqual({ readFile: 4, inflate: 4 });
		expect(await index.read(wheelName("0.1.0"))).toBeDefined();
		expect(counters).toEqual({ readFile: 4, inflate: 4 });
	}, 60_000);

	it("读不出来的归档：失败结论缓存，并发和之后的请求都不再重复解压", async () => {
		const good = archiveWith("0.1.0", strToU8("wheel ".repeat(500)));
		const broken = corruptEntry(
			archiveWith("0.2.0", strToU8("wheel ".repeat(500))),
			wheelName("0.2.0"),
		);
		const { index, skipped } = await indexOver(dir, [
			{ version: "0.1.0", bytes: good },
			{ version: "0.2.0", bytes: broken },
		]);
		const [first, second] = await Promise.all([index.wheels(), index.wheels()]);
		// 0.2.0 的解压只试了一次（并发共用）；0.1.0 正常。
		expect(first.map((w) => w.version)).toEqual(["0.1.0"]);
		expect(second.map((w) => w.version)).toEqual(["0.1.0"]);
		const reads = counters.readFile;
		const inflates = counters.inflate;
		expect(reads).toBe(2);
		expect(inflates).toBe(2);

		await index.wheels();
		expect(counters).toEqual({ readFile: reads, inflate: inflates });
		expect(skipped.filter((s) => s.version === "0.2.0")).toHaveLength(3);
		for (const item of skipped.filter((s) => s.version === "0.2.0")) {
			expect(item.reason).toBe(skipped[1]?.reason);
		}
	});

	it("没有 wheel 的归档：结论照旧缓存，不重新读文件", async () => {
		const none = zipSync(
			{
				"sfly-package.json": strToU8(
					JSON.stringify(packageMetadata({ name: "sfly-std", version: "0.1.0" })),
				),
			},
			{ mtime: new Date("2026-01-01T00:00:00Z") },
		);
		const { index, skipped } = await indexOver(dir, [{ version: "0.1.0", bytes: none }]);
		expect(await index.wheels()).toEqual([]);
		expect(await index.wheels()).toEqual([]);
		expect(skipped).toHaveLength(2);
		expect(counters).toEqual({ readFile: 1, inflate: 0 });
	});
});
