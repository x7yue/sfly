import { promisify } from "node:util";
import { inflateRaw, inflateRawSync } from "node:zlib";
import { strFromU8 } from "fflate";

/** 异步解压用 libuv 的线程池，不占主线程的事件循环（#1232）。 */
const inflateRawAsync = promisify(inflateRaw);

/** 读取指定的节点包条目。 */

export type ZipErrorKind = "invalid" | "too_large" | "too_many_entries";

/** 一份节点包归档里条目数的上限。`sfly build` 打的包恰好两条（元信息和 wheel）。 */
export const MAX_ZIP_ENTRIES = 1024;

export class ZipError extends Error {
	readonly kind: ZipErrorKind;

	constructor(kind: ZipErrorKind, message: string) {
		super(message);
		this.name = "ZipError";
		this.kind = kind;
	}
}

interface CentralEntry {
	name: string;
	/** 0 存储、8 deflate。 */
	compression: number;
	/** 压缩后的字节数（条目头自报）。 */
	size: number;
	/** 解压后的字节数（条目头自报，不可信）。 */
	originalSize: number;
	offset: number;
	/** 大小或偏移用了 zip64 的扩展字段。 */
	zip64: boolean;
}

const END_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_END_SIGNATURE = 0x06064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const UTF8_FLAG = 2048;
const ZIP64_MARKER = 0xffffffff;
/** 结束记录后面的注释最长 65535 字节。 */
const END_SEARCH_BYTES = 22 + 65535;

const b2 = (d: Uint8Array, at: number): number => (d[at] ?? 0) | ((d[at + 1] ?? 0) << 8);
const b4 = (d: Uint8Array, at: number): number =>
	((d[at] ?? 0) | ((d[at + 1] ?? 0) << 8) | ((d[at + 2] ?? 0) << 16) | ((d[at + 3] ?? 0) << 24)) >>>
	0;

/** zip64 记录里的 8 字节字段；高 32 位非 0 的值一律不接受（`reject` 给出拒绝的错误）。 */
const b8 = (d: Uint8Array, at: number, reject: () => ZipError): number => {
	if (b4(d, at + 4) !== 0) throw reject();
	return b4(d, at);
};

const invalid = (message = "节点包不是有效的 zip 归档") => new ZipError("invalid", message);

function findEnd(archive: Uint8Array): number {
	const lowest = Math.max(0, archive.length - END_SEARCH_BYTES);
	for (let at = archive.length - 22; at >= lowest; at--) {
		if (b4(archive, at) === END_SIGNATURE) return at;
	}
	throw invalid();
}

/**
 * 中央目录里的条目，按它们在目录里的先后，一个一个交出，不攒成数组。
 * 条目总数取自结束记录，超过 `maxEntries` 时在交出第一个之前就拒绝。
 */
function* centralEntries(archive: Uint8Array, maxEntries: number): Generator<CentralEntry> {
	const end = findEnd(archive);
	let count = b2(archive, end + 8);
	let at = b4(archive, end + 16);
	if (end >= 20 && b4(archive, end - 20) === ZIP64_LOCATOR_SIGNATURE) {
		const zip64End = b4(archive, end - 12);
		if (b4(archive, zip64End) === ZIP64_END_SIGNATURE) {
			const tooMany = () => new ZipError("too_many_entries", `归档里的条目数超过 ${maxEntries}`);
			count = b8(archive, zip64End + 32, tooMany);
			b8(archive, zip64End + 40, () => invalid());
			at = b8(archive, zip64End + 48, () => invalid());
		}
	}
	if (count > maxEntries) {
		throw new ZipError("too_many_entries", `归档里的条目数超过 ${maxEntries}`);
	}
	for (let i = 0; i < count; i++) {
		if (at + 46 > archive.length || b4(archive, at) !== CENTRAL_SIGNATURE) throw invalid();
		const flags = b2(archive, at + 8);
		const nameLength = b2(archive, at + 28);
		const nameStart = at + 46;
		const next = nameStart + nameLength + b2(archive, at + 30) + b2(archive, at + 32);
		if (next > archive.length) throw invalid();
		const size = b4(archive, at + 20);
		const originalSize = b4(archive, at + 24);
		const offset = b4(archive, at + 42);
		yield {
			name: strFromU8(archive.subarray(nameStart, nameStart + nameLength), !(flags & UTF8_FLAG)),
			compression: b2(archive, at + 10),
			size,
			originalSize,
			offset,
			zip64: size === ZIP64_MARKER || originalSize === ZIP64_MARKER || offset === ZIP64_MARKER,
		};
		at = next;
	}
}

/** 名字满足 `matches` 的条目有几个（不解压，不保存条目）。 */
export function countZipEntries(
	archive: Uint8Array,
	matches: (name: string) => boolean,
	maxEntries = MAX_ZIP_ENTRIES,
): number {
	let count = 0;
	for (const { name } of centralEntries(archive, maxEntries)) if (matches(name)) count++;
	return count;
}

/** 名字为 `name` 的条目在归档里的位置（取目录里最后一个同名条目）。 */
interface LocatedEntry {
	compression: number;
	size: number;
	originalSize: number;
	/** 压缩数据在归档里的范围（存储的条目就是内容本身）。 */
	start: number;
	end: number;
}

/** 在归档里找到条目并检查能看的大小、偏移；找不到返回 undefined。 */
function locateEntry(
	archive: Uint8Array,
	name: string,
	maxBytes: number,
	maxEntries: number,
): LocatedEntry | undefined {
	let found: CentralEntry | undefined;
	for (const entry of centralEntries(archive, maxEntries)) if (entry.name === name) found = entry;
	if (found === undefined) return undefined;
	if (found.zip64) throw invalid(`${name} 用了 zip64 的扩展字段，不支持`);
	const { compression, size, originalSize, offset } = found;
	if (originalSize > maxBytes) throw tooLarge(name, maxBytes);
	if (offset + 30 > archive.length || b4(archive, offset) !== LOCAL_SIGNATURE) throw invalid();
	const start = offset + 30 + b2(archive, offset + 26) + b2(archive, offset + 28);
	const end = start + size;
	if (end > archive.length) throw invalid();
	return { compression, size, originalSize, start, end };
}

/**
 * 取名字叫 `name` 的条目的解压内容；没有这个条目时返回 undefined（同名有多个时取目录里最后一个）。
 * 条目数超过 `maxEntries`、解压后超过 `maxBytes`、条目头自报的大小超过 `maxBytes`、实际解压出来的字节数和自报的不一致，都抛 {@link ZipError}。
 */
export function readZipEntry(
	archive: Uint8Array,
	name: string,
	maxBytes: number,
	maxEntries = MAX_ZIP_ENTRIES,
): Uint8Array | undefined {
	const located = locateEntry(archive, name, maxBytes, maxEntries);
	if (located === undefined) return undefined;
	if (located.compression === 0) {
		if (located.size !== located.originalSize) throw invalid(`${name} 的大小和条目头里写的不一致`);
		return archive.slice(located.start, located.end);
	}
	if (located.compression !== 8) throw invalid(`${name} 的压缩方式不支持`);
	return inflateCounted(
		archive.subarray(located.start, located.end),
		name,
		located.originalSize,
		maxBytes,
	);
}

/**
 * {@link readZipEntry} 的异步版本：检查规则、返回值和抛的 {@link ZipError} 完全一样，只是 deflate 条目的解压
 * 放在 libuv 线程池里做（`zlib.inflateRaw` 的异步接口），不阻塞事件循环。存储的条目和同步版一样直接取归档里的字节。
 */
export async function readZipEntryAsync(
	archive: Uint8Array,
	name: string,
	maxBytes: number,
	maxEntries = MAX_ZIP_ENTRIES,
): Promise<Uint8Array | undefined> {
	const located = locateEntry(archive, name, maxBytes, maxEntries);
	if (located === undefined) return undefined;
	if (located.compression === 0) {
		if (located.size !== located.originalSize) throw invalid(`${name} 的大小和条目头里写的不一致`);
		return archive.slice(located.start, located.end);
	}
	if (located.compression !== 8) throw invalid(`${name} 的压缩方式不支持`);
	return inflateCountedAsync(
		archive.subarray(located.start, located.end),
		name,
		located.originalSize,
		maxBytes,
	);
}

const tooLarge = (name: string, maxBytes: number) =>
	new ZipError("too_large", `${name} 解压后超过 ${maxBytes / (1024 * 1024)} MiB`);

/** 解压失败时把 zlib 的错误映射成和同步版一致的 {@link ZipError}。 */
function inflateFailure(error: unknown, name: string, bound: number, maxBytes: number): ZipError {
	const code = (error as { code?: unknown }).code;
	if (code === "ERR_BUFFER_TOO_LARGE") {
		return bound === maxBytes
			? tooLarge(name, maxBytes)
			: invalid(`${name} 解压出来的大小和条目头里写的不一致`);
	}
	if (code === "Z_BUF_ERROR") return invalid(`${name} 的压缩数据不完整`);
	return invalid(`${name} 的压缩数据损坏`);
}

/** 解压并校验条目内容（同步，上传时读元信息用）。 */
function inflateCounted(
	data: Uint8Array,
	name: string,
	expected: number,
	maxBytes: number,
): Uint8Array {
	if (expected === 0 && data.length === 0) return new Uint8Array(0);
	const bound = Math.min(maxBytes, expected + 1);
	let out: Buffer;
	try {
		out = inflateRawSync(data, { maxOutputLength: bound });
	} catch (error) {
		throw inflateFailure(error, name, bound, maxBytes);
	}
	if (out.length !== expected) throw invalid(`${name} 解压出来的大小和条目头里写的不一致`);
	return new Uint8Array(out.buffer, out.byteOffset, out.length);
}

/** 解压并校验条目内容（异步，线程池里解压；规则与 {@link inflateCounted} 相同）。 */
async function inflateCountedAsync(
	data: Uint8Array,
	name: string,
	expected: number,
	maxBytes: number,
): Promise<Uint8Array> {
	if (expected === 0 && data.length === 0) return new Uint8Array(0);
	const bound = Math.min(maxBytes, expected + 1);
	let out: Buffer;
	try {
		out = await inflateRawAsync(data, { maxOutputLength: bound });
	} catch (error) {
		throw inflateFailure(error, name, bound, maxBytes);
	}
	if (out.length !== expected) throw invalid(`${name} 解压出来的大小和条目头里写的不一致`);
	return new Uint8Array(out.buffer, out.byteOffset, out.length);
}
