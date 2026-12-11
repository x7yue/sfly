import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { errorCodes } from "fastify";

/** 读进来的请求体：字节和它们的 SHA-256。 */
export interface LimitedBody {
	bytes: Buffer;
	/** `bytes` 的 SHA-256（十六进制）。 */
	sha256: string;
}

/**
 * 把请求体读进内存，和框架自带的 `parseAs: "buffer"` 一样：声明的长度超过上限先拒绝（413，不读），读的时候超过上限 413，
 * 读完和声明的长度对不上 400。
 *
 * 边读边做两件事，省掉读完之后的整块重活（#1230：512 MiB 的归档走一遍要 450 ms，期间控制面停着）：
 * - 算 SHA-256：发布节点包要存归档的哈希，在这里跟着各次读算完，不再拿整个归档扫第二遍（那一步要 220 ms 左右）；
 * - 声明了长度时先按声明的大小备好一块缓冲，每块直接拷进去：拷贝摊到各次读之间，不会读完再 `Buffer.concat` 一次（100 ms 左右）。
 */
export async function readLimited(
	stream: Readable,
	limit: number,
	declared?: number,
): Promise<LimitedBody> {
	if (declared !== undefined && declared > limit) throw new errorCodes.FST_ERR_CTP_BODY_TOO_LARGE();
	const hash = createHash("sha256");
	const whole = declared === undefined ? undefined : Buffer.allocUnsafe(declared);
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of stream) {
		const bytes = chunk as Buffer;
		const start = size;
		size += bytes.byteLength;
		if (size > limit) {
			stream.resume();
			throw new errorCodes.FST_ERR_CTP_BODY_TOO_LARGE();
		}
		// 比声明的还多：按读完对不上处理（400），不再往缓冲里写。
		if (whole !== undefined && size > whole.byteLength) {
			throw new errorCodes.FST_ERR_CTP_INVALID_CONTENT_LENGTH();
		}
		if (whole === undefined) chunks.push(bytes);
		else bytes.copy(whole, start);
		hash.update(bytes);
	}
	if (declared !== undefined && declared !== size) {
		throw new errorCodes.FST_ERR_CTP_INVALID_CONTENT_LENGTH();
	}
	return {
		bytes: whole?.subarray(0, size) ?? Buffer.concat(chunks, size),
		sha256: hash.digest("hex"),
	};
}

/** 内容类型解析器放进 `req.body` 的就是它；别的（没走这个解析器）不是。 */
export function isLimitedBody(value: unknown): value is LimitedBody {
	if (typeof value !== "object" || value === null) return false;
	const { bytes, sha256 } = value as Partial<LimitedBody>;
	return bytes instanceof Buffer && typeof sha256 === "string";
}
