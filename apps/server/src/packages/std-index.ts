import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PUBLIC_PROJECT } from "../projects/project-id.js";
import type { PackageRepository } from "./package-repository.js";
import { canonicalVersion, sameVersion } from "./pep440.js";
import { countZipEntries, readZipEntry, ZipError } from "./zip-entry.js";

/**
 * 标准节点包 sfly-std 在控制面的包索引里（#556，docs/ARCHITECTURE.md §4.3）。
 *
 * 一个节点包可以依赖平台自己的包 sfly-std（它不在 PyPI 上）：Agent 装节点包的依赖时把控制面的 `/simple/` 作为优先于
 * PyPI 镜像的索引（Welcome 的 `package_index_url`），开发机的 `sfly init` 项目也把 `sfly-std` 指向它。索引里的 sfly-std
 * 就是公共项目里已经发布的版本（ADR 0029：平台维护的包放在公共项目，只有平台管理员能发布），wheel 取自节点包归档
 * （`.sflypkg` 根目录里唯一的 wheel）。
 *
 * - **只有 sfly-std 这一个名字**，且只来自公共项目：别的项目里发布的 sfly-std 版本、公共项目里别的名字的包都不在索引里
 *   （索引不是「任意节点包的下载」）。
 * - **这个名字一直有回应**：公共项目里还没有 sfly-std 时，项目页是 200 和一个没有任何版本的页面，不是 404。uv 对一个名字只看
 *   第一个有回应的索引（first-index），404 才会转去下一个索引（PyPI）；所以没发布时依赖它的节点包装不上（uv 报「没有这个包的版本」），
 *   不会装上 PyPI 上有人放的同名包。
 * - **wheel 要和归档对得上**：wheel 文件名里的名字是 `sfly_std`、版本和归档登记的版本是同一个版本（PEP 440 的写法差异
 *   不算），对不上的不列并报告。索引里唯一由上传的内容决定的就是 wheel（uv 从文件名读版本），不核对的话 `0.6.0` 的
 *   归档里放一个 `7.0.0` 的 wheel，页上就列 7.0.0，Agent 也装上 7.0.0。
 * - **同一个版本只列一次**：按规范化后的版本去重（`0.8.0`、`0.8`、`0.8.0.0` 是同一个版本，PEP 440），只列最早发布的那个
 *   归档里的 wheel，后面的不列并报告。归档按「名字@版本」的写法区分，写法不同的同一个版本能各发布一次；不去重的话后发布的
 *   归档里的 wheel 会和先发布的一起出现在页上，uv 装 `==0.8.0` 时可能选中后者的内容，绕过「已发布的版本不能覆盖」。
 * - **wheel 解压后有大小上限**（{@link MAX_WHEEL_BYTES}）：按实际解压出来的字节数边解边数，超过就停，归档的条目数也有上限
 *   （`zip-entry.ts`）；超过的版本不列并报告，不让索引失败。
 * - 归档和 wheel 都不可变（`名字@版本` 不能覆盖），所以每个归档的 wheel 摘要算一次、按归档的 sha256 缓存；归档读不出来
 *   （解压超限、格式不对）的结论也缓存，同一个归档不会每次请求都再解压一遍。
 */
export const STD_PACKAGE = "sfly-std";

/** 索引里 sfly-std 的 wheel 解压后的字节数上限；超过的版本不列出。 */
export const MAX_WHEEL_BYTES = 32 * 1024 * 1024;

/** 索引里的一个 sfly-std wheel。 */
export interface StdWheel {
	version: string;
	filename: string;
	/** wheel 本身的 sha256（PEP 503 链接里的 `#sha256=`），不是归档的。 */
	sha256: string;
	requiresPython: string;
}

/** wheel 的文件名（PEP 427）里的发行版名：`sfly_std`。 */
const DISTRIBUTION = "sfly_std";

/**
 * wheel 文件名 `{发行版}-{版本}(-{构建})?-{python}-{abi}-{平台}.whl`（PEP 427）里的发行版名和版本；发行版名里的 `-` 都已经
 * 转成 `_`，所以按 `-` 分就行。不是这个格式时返回 undefined。
 */
function parseWheelName(filename: string): { distribution: string; version: string } | undefined {
	if (!filename.endsWith(".whl")) return undefined;
	const parts = filename.slice(0, -".whl".length).split("-");
	const [distribution, version] = parts;
	if (parts.length < 5 || parts.length > 6 || !distribution || !version) return undefined;
	return { distribution: distribution.toLowerCase().replace(/[-_.]+/g, "_"), version };
}

interface Cached {
	filename: string;
	sha256: string;
}

export function createStdIndex({
	packages,
	onSkipped,
}: {
	packages: PackageRepository;
	/** 某个版本因为归档读不出来、里面的 wheel 不是 sfly_std 的而没有列出：报告，不让整个索引失败。 */
	onSkipped: (version: string, reason: string) => void;
}) {
	// 键是归档的 sha256；归档不可变，缓存永远有效。值是 wheel 的文件名和摘要、没有 wheel（null）、读不出来的原因。
	const cache = new Map<string, Cached | null | ZipError>();

	async function wheelOf(archive: { path: string; sha256: string }): Promise<Cached | undefined> {
		const hit = cache.get(archive.sha256);
		if (hit instanceof ZipError) throw hit;
		if (hit !== undefined) return hit ?? undefined;
		try {
			const found = extractWheel(new Uint8Array(await readFile(archive.path)));
			const cached = found && { filename: found.filename, sha256: sha256(found.bytes) };
			cache.set(archive.sha256, cached ?? null);
			return cached;
		} catch (error) {
			if (error instanceof ZipError) cache.set(archive.sha256, error);
			throw error;
		}
	}

	/** 公共项目里已发布的 sfly-std 版本和它们的 wheel，按发布的先后；读不出 wheel 的版本跳过并报告。 */
	async function entries() {
		const found: Array<{ wheel: StdWheel; archive: { path: string } }> = [];
		for (const archive of await packages.archivesIn(PUBLIC_PROJECT, STD_PACKAGE)) {
			try {
				const wheel = await wheelOf(archive);
				const parsed = wheel && parseWheelName(wheel.filename);
				if (!wheel || parsed?.distribution !== DISTRIBUTION) {
					onSkipped(
						archive.version,
						`归档里的 wheel 不是 ${DISTRIBUTION} 的：${wheel?.filename ?? "没有 wheel"}`,
					);
					continue;
				}
				if (!sameVersion(parsed.version, archive.version)) {
					onSkipped(
						archive.version,
						`归档里的 wheel 的版本和归档登记的版本不一致：${wheel.filename}（归档登记的是 ${archive.version}）`,
					);
					continue;
				}
				// 同一个版本（规范化之后）只列最早发布的那个；`sameVersion` 已经通过，所以一定有规范化的写法。
				const canonical = canonicalVersion(archive.version);
				const earlier = found.find((e) => canonicalVersion(e.wheel.version) === canonical);
				if (earlier) {
					onSkipped(
						archive.version,
						`和更早发布的 ${earlier.wheel.version} 是同一个版本（${canonical}），不重复列：${wheel.filename}`,
					);
					continue;
				}
				found.push({
					wheel: {
						version: archive.version,
						filename: wheel.filename,
						sha256: wheel.sha256,
						requiresPython: archive.requiresPython,
					},
					archive,
				});
			} catch (error) {
				onSkipped(archive.version, error instanceof Error ? error.message : String(error));
			}
		}
		return found;
	}

	return {
		/** 公共项目里已发布的 sfly-std 的 wheel，按发布的先后。 */
		async wheels(): Promise<StdWheel[]> {
			return (await entries()).map((e) => e.wheel);
		},

		/** 按文件名取一个 wheel 的内容；不在索引里（没有这个文件名，或属于别的项目）时返回 undefined。 */
		async read(filename: string): Promise<Uint8Array | undefined> {
			const found = (await entries()).find((e) => e.wheel.filename === filename);
			if (!found) return undefined;
			return extractWheel(new Uint8Array(await readFile(found.archive.path)))?.bytes;
		},
	};
}

export type StdIndex = ReturnType<typeof createStdIndex>;

/** 节点包归档根目录里唯一的 wheel（和 Agent 装包时取的一样，Agent 的 `extract_wheel`）；解压超限、归档读不出来时抛 {@link ZipError}。 */
function extractWheel(archive: Uint8Array): { filename: string; bytes: Uint8Array } | undefined {
	const wheels: string[] = [];
	countZipEntries(archive, (name) => {
		const isWheel = !name.includes("/") && name.endsWith(".whl");
		if (isWheel) wheels.push(name);
		return isWheel;
	});
	const [filename] = wheels;
	if (wheels.length !== 1 || filename === undefined) return undefined;
	const bytes = readZipEntry(archive, filename, MAX_WHEEL_BYTES);
	return bytes && { filename, bytes };
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
