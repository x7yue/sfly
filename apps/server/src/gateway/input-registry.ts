// 一条连接上正在收的消息的缓冲登记。
const EMPTY = Buffer.alloc(0);

/** 登记表在登记对象自己身上记两项：登记在哪个表、登记了多少字节。登记表本身只记个数和总字节。 */
export interface RegistryOwner {
	inputRegistry: InputRegistry | undefined;
	inputBytes: number;
}

export class InputRegistry {
	#held = 0;
	#count = 0;

	/** 现在登记着的字节数。 */
	get held(): number {
		return this.#held;
	}

	/** 现在登记着的缓冲个数。 */
	get count(): number {
		return this.#count;
	}

	/** 为 `owner` 留出一块 `bytes` 字节的缓冲并登记；同一个 `owner` 同时只能有一块。 */
	acquire(owner: RegistryOwner, bytes: number): Buffer {
		if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError("invalid byte count");
		if (owner.inputRegistry !== undefined) throw new Error("buffer already registered");
		const buffer = bytes === 0 ? EMPTY : Buffer.allocUnsafeSlow(bytes);
		owner.inputRegistry = this;
		owner.inputBytes = bytes;
		this.#count += 1;
		this.#held += bytes;
		return buffer;
	}

	/** 归还 `owner` 的缓冲；没有在这个表登记过（或已经归还）返回 false。 */
	release(owner: RegistryOwner): boolean {
		if (owner.inputRegistry !== this) return false;
		owner.inputRegistry = undefined;
		this.#count -= 1;
		this.#held -= owner.inputBytes;
		owner.inputBytes = 0;
		return true;
	}
}
