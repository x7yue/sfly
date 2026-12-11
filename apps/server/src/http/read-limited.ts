import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { errorCodes } from "fastify";

const EMPTY = Buffer.alloc(0);

/** 读进来的请求体：字节和它们的 SHA-256。 */
export interface LimitedBody {
	/**
	 * 可能是一块更大缓冲里的视图：只用这 `byteLength` 个字节，不要用 `.buffer`（它比视图大，后面是没写过的内存）。
	 */
	bytes: Buffer;
	/** `bytes` 的 SHA-256（十六进制）。 */
	sha256: string;
}

/**
 * 把请求体读进内存，和框架自带的 `parseAs: "buffer"` 一样：声明的长度超过上限先拒绝（413，不读），读的时候超过上限 413，
 * 大小和声明的长度对不上 400，读的时候流出错（客户端中途断开）也是 400。被拒绝时不销毁流：这条流就是连接本身。
 *
 * 边读边做两件事，省掉读完之后的整块重活（#1230：512 MiB 的归档走一遍要 450 ms，期间控制面停着）：
 * - 算 SHA-256：发布节点包要存归档的哈希，在这里跟着各次读算完，不再拿整个归档扫第二遍（那一步要 220 ms 左右）；
 * - 声明了长度时按声明的大小备好一块缓冲，每块直接拷进去：拷贝摊到各次读之间，不会读完再合成一整块（100 ms 左右）。
 *   缓冲等第一块数据到了才分配，声明了长度却一个字节都不发的请求不占内存；发了一个字节就备满声明的大小，多出来的
 *   是没写过的地址空间（不占物理内存）。声明的长度不可信，按它备缓冲是这里接受的取舍：换成「满了再翻倍」会把整块
 *   拷贝找回来，那正是要省掉的。
 *
 * 没声明长度（分块上传）时只能读完再合成一整块，但每抄一段让出一次事件循环，整包拷贝不再是一段（{@link gather}）。
 */
export async function readLimited(
	stream: Readable,
	limit: number,
	declared?: number,
): Promise<LimitedBody> {
	if (declared !== undefined && declared > limit) throw new errorCodes.FST_ERR_CTP_BODY_TOO_LARGE();
	const hash = createHash("sha256");
	let whole: Buffer | undefined;
	let overflow = false;
	const chunks: Buffer[] = [];
	let size = 0;
	// 不按默认的「提前退出就销毁流」：这条流就是连接本身，销毁它会把 socket 一起关掉，413 根本发不出去。
	// 框架自带的读法也是摘掉读的人、让剩下的字节流掉，再由它回错误并关连接。
	const iterator = stream.iterator({ destroyOnReturn: false }) as NodeJS.AsyncIterator<Buffer>;
	for (;;) {
		const next = await nextChunk(iterator);
		if (next.done === true) break;
		const bytes = next.value;
		const start = size;
		size += bytes.byteLength;
		// 超过上限：不读完就拒绝。剩下的字节放掉，连接留给框架回 413。
		if (size > limit) {
			await iterator.return?.();
			stream.resume();
			throw new errorCodes.FST_ERR_CTP_BODY_TOO_LARGE();
		}
		if (declared === undefined) {
			chunks.push(bytes);
		} else {
			whole ??= allocate(declared);
			// 比声明的多：不再往缓冲里写，读完按长度对不上拒绝（同一份字节不管怎么切块，报的都一样）。
			if (size > whole.byteLength) overflow = true;
			else bytes.copy(whole, start);
		}
		hash.update(bytes);
	}
	if (declared !== undefined && (overflow || declared !== size)) {
		throw new errorCodes.FST_ERR_CTP_INVALID_CONTENT_LENGTH();
	}
	return {
		bytes: whole?.subarray(0, size) ?? (await gather(chunks, size)),
		sha256: hash.digest("hex"),
	};
}

/**
 * 取下一块。读的时候出错（客户端中途断开之类）标成 400：请求体没读完是客户端那边的事，和框架自带的读法一致，
 * 不变成没有说明的 500 和一条服务器错误日志。
 */
async function nextChunk(iterator: NodeJS.AsyncIterator<Buffer>): Promise<IteratorResult<Buffer>> {
	try {
		return await iterator.next();
	} catch (error) {
		const failure = error as { statusCode?: number };
		if (failure.statusCode === undefined) failure.statusCode = 400;
		throw failure;
	}
}

/** 按声明的长度备一块缓冲；备不出来（地址空间不够之类）按「服务器放不下这么大的请求体」拒绝，不留成没说明的 500。 */
function allocate(size: number): Buffer {
	try {
		return Buffer.allocUnsafe(size);
	} catch {
		throw new errorCodes.FST_ERR_CTP_BODY_TOO_LARGE();
	}
}

/** 合成一整块时，每抄这么多字节让出一次事件循环。 */
const YIELD_BYTES = 4 * 1024 * 1024;

/** 把各块抄进一整块：每抄一段让出一次事件循环，抄完一块就松开引用，抄的过程里不一直按着所有块。 */
async function gather(chunks: Buffer[], size: number): Promise<Buffer> {
	if (chunks.length === 0) return EMPTY;
	const whole = Buffer.allocUnsafe(size);
	let at = 0;
	let since = 0;
	for (let i = 0; i < chunks.length; i++) {
		const bytes = chunks[i] as Buffer;
		bytes.copy(whole, at);
		at += bytes.byteLength;
		chunks[i] = EMPTY;
		since += bytes.byteLength;
		if (since >= YIELD_BYTES) {
			since = 0;
			await new Promise((resolve) => setImmediate(resolve));
		}
	}
	return whole;
}

/** 内容类型解析器放进 `req.body` 的就是它；别的（没走这个解析器）不是。 */
export function isLimitedBody(value: unknown): value is LimitedBody {
	if (typeof value !== "object" || value === null) return false;
	const { bytes, sha256 } = value as Partial<LimitedBody>;
	return bytes instanceof Buffer && typeof sha256 === "string";
}
