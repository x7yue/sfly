import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PUBLIC_PROJECT } from "../projects/project-id.js";
import type { PackageRepository } from "./package-repository.js";
import { canonicalVersion, sameVersion } from "./pep440.js";
import { countZipEntries, readZipEntryAsync, ZipError } from "./zip-entry.js";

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
 * - **解压后的 wheel 字节也缓存**（#1232）：下载路由每次都要返回整个 wheel，原来每次都重读归档、同步解压、算 sha256
 *   （32 MiB 的 wheel 要 58–59 ms 的主线程时间）。现在解压后的字节按归档 sha256 记在 LRU 里，总字节数不超过
 *   {@link MAX_CACHED_WHEEL_BYTES}（两倍 {@link MAX_WHEEL_BYTES}：能同时留住当前和上一个发布的最大 wheel，不会无限增长）；
 *   被挤出去的归档再下载时重新读、重新解压。解压本身改走异步接口（{@link readZipEntryAsync}，libuv 线程池），
 *   同一个归档的并发请求共用一次读文件和解压（in-flight promise 表），失败结论照旧缓存。
 *   缓存里的字节是共享的只读 `Uint8Array`：调用方不得改写（下载路由直接把它交给 `reply.send`，不复制）。
 */
export const STD_PACKAGE = "sfly-std";

/** 索引里 sfly-std 的 wheel 解压后的字节数上限；超过的版本不列出。 */
export const MAX_WHEEL_BYTES = 32 * 1024 * 1024;

/** 解压后的 wheel 字节缓存的总字节数上限（LRU 淘汰）：两倍 {@link MAX_WHEEL_BYTES}。 */
export const MAX_CACHED_WHEEL_BYTES = 2 * MAX_WHEEL_BYTES;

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

interface Extracted extends Cached {
	/** 解压后的 wheel 字节；共享的只读缓冲，调用方不得改写。 */
	bytes: Uint8Array;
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
	// 解压后的 wheel 字节按归档的 sha256 缓存（LRU，总量不超过 MAX_CACHED_WHEEL_BYTES）。
	const bytesCache = new Map<string, Uint8Array>();
	let cachedBytes = 0;
	// 同一个归档正在读/解压时，并发的请求等同一个 promise，不重复读文件、解压。
	const extracting = new Map<string, Promise<Extracted | undefined>>();

	const forgetBytes = (sha: string): void => {
		const old = bytesCache.get(sha);
		if (old === undefined) return;
		bytesCache.delete(sha);
		cachedBytes -= old.byteLength;
	};

	const rememberBytes = (sha: string, bytes: Uint8Array): void => {
		forgetBytes(sha);
		if (bytes.byteLength > MAX_CACHED_WHEEL_BYTES) return;
		while (cachedBytes + bytes.byteLength > MAX_CACHED_WHEEL_BYTES) {
			const oldest = bytesCache.keys().next();
			if (oldest.done) break;
			forgetBytes(oldest.value);
		}
		bytesCache.set(sha, bytes);
		cachedBytes += bytes.byteLength;
	};

	const lookupBytes = (sha: string): Uint8Array | undefined => {
		const bytes = bytesCache.get(sha);
		if (bytes === undefined) return undefined;
		// 命中的挪到最近使用的位置：淘汰的是最久没用的。
		bytesCache.delete(sha);
		bytesCache.set(sha, bytes);
		return bytes;
	};

	/** 读归档、异步解压 wheel、算摘要；同一归档并发只做一次。结论（包括 ZipError 和没有 wheel）写进 cache。 */
	function extractOnce(archive: { path: string; sha256: string }): Promise<Extracted | undefined> {
		const running = extracting.get(archive.sha256);
		if (running !== undefined) return running;
		const promise = (async () => {
			try {
				const known = cache.get(archive.sha256);
				const found = await extractWheel(new Uint8Array(await readFile(archive.path)));
				if (!found) {
					cache.set(archive.sha256, null);
					return undefined;
				}
				// 字节缓存被 LRU 挤出去后重新解压时，cache 里已经有这个归档的 wheel 摘要（归档不可变），直接复用，
				// 不再对大 wheel 重算一遍 sha256；第一次解压才需要算。
				const digest =
					known !== undefined && known !== null && !(known instanceof ZipError)
						? known.sha256
						: sha256(found.bytes);
				const extracted: Extracted = {
					filename: found.filename,
					sha256: digest,
					bytes: found.bytes,
				};
				if (known === undefined) {
					cache.set(archive.sha256, { filename: found.filename, sha256: digest });
				}
				rememberBytes(archive.sha256, found.bytes);
				return extracted;
			} catch (error) {
				if (error instanceof ZipError) cache.set(archive.sha256, error);
				throw error;
			} finally {
				extracting.delete(archive.sha256);
			}
		})();
		extracting.set(archive.sha256, promise);
		return promise;
	}

	async function wheelOf(archive: { path: string; sha256: string }): Promise<Cached | undefined> {
		const hit = cache.get(archive.sha256);
		if (hit instanceof ZipError) throw hit;
		if (hit !== undefined) return hit ?? undefined;
		const extracted = await extractOnce(archive);
		return extracted ? { filename: extracted.filename, sha256: extracted.sha256 } : undefined;
	}

	/** 公共项目里已发布的 sfly-std 版本和它们的 wheel，按发布的先后；读不出 wheel 的版本跳过并报告。 */
	async function entries() {
		const found: Array<{ wheel: StdWheel; archive: { path: string; sha256: string } }> = [];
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
			const cached = lookupBytes(found.archive.sha256);
			if (cached !== undefined) return cached;
			// 字节缓存里没有（被 LRU 挤出去了）：重新读归档、解压；同一归档的并发请求仍只做一次。
			const extracted = await extractOnce(found.archive);
			return extracted?.bytes;
		},
	};
}

export type StdIndex = ReturnType<typeof createStdIndex>;

/** 节点包归档根目录里唯一的 wheel（和 Agent 装包时取的一样，Agent 的 `extract_wheel`）；解压超限、归档读不出来时抛 {@link ZipError}。 */
async function extractWheel(
	archive: Uint8Array,
): Promise<{ filename: string; bytes: Uint8Array } | undefined> {
	const wheels: string[] = [];
	countZipEntries(archive, (name) => {
		const isWheel = !name.includes("/") && name.endsWith(".whl");
		if (isWheel) wheels.push(name);
		return isWheel;
	});
	const [filename] = wheels;
	if (wheels.length !== 1 || filename === undefined) return undefined;
	const bytes = await readZipEntryAsync(archive, filename, MAX_WHEEL_BYTES);
	return bytes && { filename, bytes };
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
