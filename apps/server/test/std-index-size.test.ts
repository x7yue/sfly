import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { strToU8 } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PackageRepository } from "../src/packages/package-repository.js";
import { createStdIndex, MAX_WHEEL_BYTES } from "../src/packages/std-index.js";
import { MAX_ZIP_ENTRIES } from "../src/packages/zip-entry.js";
import { packageArchive, packageMetadata } from "./support/package-archive.js";
import { publishIntoPublicProject } from "./support/std-package.js";
import { makeTempDir } from "./support/temp-dir.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";
import { declareSize } from "./support/zip-declared-size.js";

const MIB = 1024 * 1024;

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const wheelName = (version: string) => `sfly_std-${version}-py3-none-any.whl`;

const archiveWith = (
	version: string,
	wheel: Uint8Array,
	extra: Record<string, Uint8Array> = {},
): Uint8Array =>
	packageArchive(packageMetadata({ name: "sfly-std", version, requires_python: ">=3.10" }), {
		[wheelName(version)]: wheel,
		...extra,
	});

const zeros = (bytes: number) => new Uint8Array(bytes);

const withFillers = (version: string, entries: number): Uint8Array => {
	const files: Record<string, Uint8Array> = {};
	for (let i = 2; i < entries; i++) files[`f${i}`] = new Uint8Array(0);
	return archiveWith(version, strToU8("wheel"), files);
};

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

describe("索引里 sfly-std 的 wheel 解压后的大小", () => {
	let dir: string;
	beforeAll(async () => {
		dir = await makeTempDir("sfly-std-index-");
	});
	afterAll(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("恰好等于上限的 wheel 列出、读得出来；多一个字节的不列，不影响别的版本", async () => {
		const { index, skipped } = await indexOver(dir, [
			{ version: "0.1.0", bytes: archiveWith("0.1.0", zeros(MAX_WHEEL_BYTES)) },
			{ version: "0.2.0", bytes: archiveWith("0.2.0", zeros(MAX_WHEEL_BYTES + 1)) },
		]);
		const listed = await index.wheels();
		expect(listed.map((w) => w.version)).toEqual(["0.1.0"]);
		expect(listed[0]?.sha256).toBe(sha256(zeros(MAX_WHEEL_BYTES)));
		expect(skipped).toEqual([
			{ version: "0.2.0", reason: expect.stringContaining(`${MAX_WHEEL_BYTES / MIB} MiB`) },
		]);
		expect((await index.read(wheelName("0.1.0")))?.length).toBe(MAX_WHEEL_BYTES);
		expect(await index.read(wheelName("0.2.0"))).toBeUndefined();
	});

	it("解压后远大于上限的 wheel 不列", async () => {
		const bomb = archiveWith("0.1.0", zeros(256 * MIB));
		expect(bomb.length).toBeLessThan(4 * MIB);
		const { index, skipped } = await indexOver(dir, [{ version: "0.1.0", bytes: bomb }]);
		expect(await index.wheels()).toEqual([]);
		expect(skipped).toHaveLength(1);
	});

	it("条目头自报的大小作假的 wheel 不列", async () => {
		const declaredHigh = declareSize(
			archiveWith("0.1.0", strToU8("wheel")),
			wheelName("0.1.0"),
			0xfffffff0,
		);
		const declaredLow = declareSize(
			archiveWith("0.2.0", zeros(16 * MIB)),
			wheelName("0.2.0"),
			1024,
		);
		const declaredOneOff = declareSize(
			archiveWith("0.3.0", strToU8("wheel")),
			wheelName("0.3.0"),
			4,
		);
		const { index, skipped } = await indexOver(dir, [
			{ version: "0.1.0", bytes: declaredHigh },
			{ version: "0.2.0", bytes: declaredLow },
			{ version: "0.3.0", bytes: declaredOneOff },
		]);
		expect(await index.wheels()).toEqual([]);
		expect(skipped.map((s) => s.version)).toEqual(["0.1.0", "0.2.0", "0.3.0"]);
	});

	it("归档的条目数恰好等于上限的列出，多一条的不列", async () => {
		const { index, skipped } = await indexOver(dir, [
			{ version: "0.1.0", bytes: withFillers("0.1.0", MAX_ZIP_ENTRIES) },
			{ version: "0.2.0", bytes: withFillers("0.2.0", MAX_ZIP_ENTRIES + 1) },
		]);
		expect((await index.wheels()).map((w) => w.version)).toEqual(["0.1.0"]);
		expect(skipped.map((s) => s.version)).toEqual(["0.2.0"]);
	});

	it("根目录里没有 wheel、有两个 wheel 的归档不列", async () => {
		const none = packageArchive(packageMetadata({ name: "sfly-std", version: "0.1.0" }), {
			"nested/sfly_std-0.1.0-py3-none-any.whl": strToU8("wheel"),
		});
		const two = archiveWith("0.2.0", strToU8("wheel"), {
			"sfly_std-0.2.1-py3-none-any.whl": strToU8("other"),
		});
		const { index, skipped } = await indexOver(dir, [
			{ version: "0.1.0", bytes: none },
			{ version: "0.2.0", bytes: two },
			{ version: "0.3.0", bytes: archiveWith("0.3.0", strToU8("wheel")) },
		]);
		expect((await index.wheels()).map((w) => w.version)).toEqual(["0.3.0"]);
		expect(skipped.map((s) => s.version)).toEqual(["0.1.0", "0.2.0"]);
	});

	it("不是 zip 的归档不列，不让索引失败", async () => {
		const { index, skipped } = await indexOver(dir, [
			{ version: "0.1.0", bytes: strToU8("not a zip") },
			{ version: "0.2.0", bytes: archiveWith("0.2.0", strToU8("wheel")) },
		]);
		expect((await index.wheels()).map((w) => w.version)).toEqual(["0.2.0"]);
		expect(skipped.map((s) => s.version)).toEqual(["0.1.0"]);
	});

	it("读不出来的归档，结论和读得出来的一样缓存：再来一次请求不会重新解压", async () => {
		const { index, skipped, stored } = await indexOver(dir, [
			{ version: "0.1.0", bytes: archiveWith("0.1.0", zeros(MAX_WHEEL_BYTES + 1)) },
		]);
		await index.wheels();
		await unlink((stored[0] as Stored).path);
		await index.wheels();
		expect(skipped).toHaveLength(2);
		expect(skipped[1]).toEqual(skipped[0]);
	});

	it("读文件出错（不是归档的问题）不缓存，文件回来之后又能列出", async () => {
		const { index, skipped, stored } = await indexOver(dir, [
			{ version: "0.1.0", bytes: archiveWith("0.1.0", strToU8("wheel")) },
		]);
		const path = (stored[0] as Stored).path;
		await unlink(path);
		expect(await index.wheels()).toEqual([]);
		expect(skipped).toHaveLength(1);
		await writeFile(path, archiveWith("0.1.0", strToU8("wheel")));
		expect((await index.wheels()).map((w) => w.version)).toEqual(["0.1.0"]);
	});
});

describe("控制面的包索引：解压超限的 sfly-std 版本", () => {
	let cp: TestControlPlane;
	const good = strToU8("wheel 0.1.0");

	beforeAll(async () => {
		cp = await startTestControlPlane({ version: "1.2.3" });
		await publishIntoPublicProject(cp, archiveWith("0.1.0", good), {
			name: "sfly-std",
			version: "0.1.0",
		});
		await publishIntoPublicProject(cp, archiveWith("0.2.0", zeros(256 * MIB)), {
			name: "sfly-std",
			version: "0.2.0",
		});
		await publishIntoPublicProject(
			cp,
			declareSize(archiveWith("0.3.0", zeros(16 * MIB)), wheelName("0.3.0"), 0xfffffff0),
			{ name: "sfly-std", version: "0.3.0" },
		);
	}, 120_000);
	afterAll(async () => {
		await cp?.close();
	});

	it("项目页只列正常的版本，超限的不列", async () => {
		const res = await cp.fetch("/simple/sfly-std/");
		expect(res.status).toBe(200);
		const names = [...(await res.text()).matchAll(/>([^<]*\.whl)</g)].map((m) => m[1]);
		expect(names).toEqual([wheelName("0.1.0")]);
	});

	it("正常版本的 wheel 照常下载，超限版本的文件名得到 404", async () => {
		const ok = await cp.fetch(`/simple/sfly-std/files/${wheelName("0.1.0")}`);
		expect(ok.status).toBe(200);
		expect(new Uint8Array(await ok.arrayBuffer())).toEqual(good);
		for (const version of ["0.2.0", "0.3.0"]) {
			expect((await cp.fetch(`/simple/sfly-std/files/${wheelName(version)}`)).status).toBe(404);
		}
	});
});

describe("子进程里整理索引", () => {
	let dir: string;
	beforeAll(async () => {
		dir = await makeTempDir("sfly-std-index-mem-");
	});
	afterAll(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	const run = async (label: string, archive: Uint8Array) => {
		const path = join(dir, `${label}.sflypkg`);
		await writeFile(path, archive);
		// 固定子进程的内存回收方式，让两次读数可以比较。
		const child = spawnSync(
			process.execPath,
			[
				"--no-concurrent-marking",
				"--import",
				"tsx",
				join(import.meta.dirname, "support/std-index-child.mjs"),
				path,
			],
			{ encoding: "utf8", cwd: join(import.meta.dirname, "..") },
		);
		expect(child.status, child.stderr).toBe(0);
		return JSON.parse(child.stdout) as {
			listed: string[];
			readBytes?: number;
			skipped: string[];
			growthKb: number;
		};
	};

	it("解压后远大于上限的 wheel 被拒，进程内存涨的量有界，和实际解压出来多大无关", async () => {
		const budgetKb = (MAX_WHEEL_BYTES / 1024) * 6;
		const bomb = archiveWith("0.1.0", zeros(256 * MIB));

		const normal = await run("normal", archiveWith("0.1.0", strToU8("wheel")));
		expect(normal.listed).toEqual([wheelName("0.1.0")]);
		expect(normal.readBytes).toBe(5);

		const huge = await run("huge", bomb);
		expect(huge.listed).toEqual([]);
		expect(huge.skipped).toHaveLength(1);
		expect(huge.growthKb).toBeLessThan(32 * 1024);

		const atLimit = (actual: number) =>
			run(
				`limit-${actual}`,
				declareSize(archiveWith("0.1.0", zeros(actual * MIB)), wheelName("0.1.0"), MAX_WHEEL_BYTES),
			);
		const small = await atLimit(128);
		const large = await atLimit(256);
		for (const declaredAtLimit of [small, large]) {
			expect(declaredAtLimit.listed).toEqual([]);
			expect(declaredAtLimit.growthKb).toBeLessThan(budgetKb);
		}
		expect(Math.abs(large.growthKb - small.growthKb)).toBeLessThan(16 * 1024);

		const declaredLow = await run("low", declareSize(bomb, wheelName("0.1.0"), 1024));
		expect(declaredLow.listed).toEqual([]);
		expect(declaredLow.growthKb).toBeLessThan(budgetKb);

		const declaredHigh = await run(
			"high",
			declareSize(archiveWith("0.1.0", strToU8("wheel")), wheelName("0.1.0"), 0xfffffff0),
		);
		expect(declaredHigh.listed).toEqual([]);
		expect(declaredHigh.growthKb).toBeLessThan(32 * 1024);
	}, 120_000);
});
