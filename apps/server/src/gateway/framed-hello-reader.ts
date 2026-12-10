// 读取握手请求的第一条消息。
import { Code, ConnectError } from "@connectrpc/connect";

export type ReaderState =
	| "waiting-for-frame"
	| "waiting-for-slot"
	| "decoding"
	| "authenticated"
	| "closed";

export type ReaderViolation = "same-chunk" | "while-waiting" | "at-authenticated";

const violations = new WeakSet<ConnectError>();
const sizeRefusals = new WeakMap<ConnectError, { size: number; limit: number }>();

function handshakeViolation(): ConnectError {
	const error = new ConnectError("invalid handshake", Code.Aborted);
	violations.add(error);
	return error;
}

export function isHandshakeViolation(error: unknown): boolean {
	return error instanceof ConnectError && violations.has(error);
}

function sizeRefused(message: string, code: Code, size: number, limit: number): ConnectError {
	const error = new ConnectError(message, code);
	sizeRefusals.set(error, { size, limit });
	return error;
}

export function helloSizeRefusal(error: unknown): { size: number; limit: number } | undefined {
	return error instanceof ConnectError ? sizeRefusals.get(error) : undefined;
}

export interface FramedHelloReaderOptions {
	source: () => AsyncIterable<Uint8Array>;
	readMaxBytes: number;
	helloMaxBytes: number;
	tooLargeMessage: (size: number, limit: number) => string;
	helloTooLargeMessage: string;
	begin: (declared: number) => boolean;
	charge: (bytes: number) => boolean;
	admit: (size: number) => Promise<void>;
	/** 把这条流上已经排进来、还没有被读走的字节读走，返回读走了多少字节。 */
	takeQueued: () => number;
	/** 读口进入、离开「不读数据」的状态时调用：调用方在这期间盯着有没有新字节到达，到了就调 {@link FramedHelloReader.onArrival}。 */
	watch?: (on: boolean) => void;
	onViolation: (point: ReaderViolation) => void;
	onBudgetRefused: () => ConnectError;
	/** 认证通过之后的消息由它收齐、再交给连接库（不给就原样交出后面的字节）。 */
	frames?: { markers(): AsyncIterable<Uint8Array>; close(): void };
}

export class FramedHelloReader {
	state: ReaderState = "waiting-for-frame";
	violation: ReaderViolation | undefined;
	deliveredBytes = 0;
	/** 认证之前，除了交给连接库的字节，又从流上读走的字节。 */
	takenBytes = 0;
	readonly #options: FramedHelloReaderOptions;
	#settle: (authenticated: boolean) => void = () => {};
	readonly #authenticated: Promise<boolean>;
	#watching = false;
	/** 已经读进来的字节（含已经交出去的）。 */
	#pulled = 0;
	/** 第一条消息在读进来的内容里结束的位置；还不知道时是 -1。 */
	#messageEnd = -1;

	constructor(options: FramedHelloReaderOptions) {
		this.#options = options;
		this.#authenticated = new Promise<boolean>((resolve) => {
			this.#settle = resolve;
		});
	}

	markAuthenticated(): boolean {
		if (this.state === "authenticated") return true;
		if (this.state !== "decoding") return false;
		if (this.#take() > 0) {
			this.#violate("at-authenticated");
			return false;
		}
		this.#watch(false);
		this.state = "authenticated";
		this.#settle(true);
		return true;
	}

	/** 第一条消息还没读进来的字节数：还不知道它有多长时是 undefined，读过了它的结尾时是负数。 */
	get unread(): number | undefined {
		return this.#messageEnd < 0 ? undefined : this.#messageEnd - this.#pulled;
	}

	/** 不读数据的状态下又有字节到达：读走它，读到了就按违规处理。 */
	onArrival(): void {
		if (this.state !== "waiting-for-slot" && this.state !== "decoding") return;
		if (this.#take() > 0) {
			this.#violate(this.state === "decoding" ? "at-authenticated" : "while-waiting");
		}
	}

	async *iterator(): AsyncGenerator<Uint8Array> {
		const options = this.#options;
		const it = options.source()[Symbol.asyncIterator]();
		try {
			const prefix = Buffer.alloc(5);
			let got = 0;
			let total = -1;
			let have = 0;
			let uncharged = 0;
			let declared = 0;
			for (;;) {
				const next = await it.next();
				if (next.done) return;
				const chunk = next.value;
				this.#pulled += chunk.length;
				let offset = 0;
				while (got < 5 && offset < chunk.length) prefix[got++] = chunk[offset++] as number;
				if (got === 5 && total < 0) {
					declared = prefix.readUInt32BE(1);
					this.#messageEnd = 5 + declared;
					if (declared > options.readMaxBytes) {
						throw sizeRefused(
							options.tooLargeMessage(declared, options.readMaxBytes),
							Code.ResourceExhausted,
							declared,
							options.readMaxBytes,
						);
					}
					if (declared > options.helloMaxBytes) {
						throw sizeRefused(
							options.helloTooLargeMessage,
							Code.FailedPrecondition,
							declared,
							options.helloMaxBytes,
						);
					}
					if (!options.begin(declared)) {
						throw sizeRefused(
							options.helloTooLargeMessage,
							Code.FailedPrecondition,
							declared,
							options.helloMaxBytes,
						);
					}
					total = 5 + declared;
				}
				if (total < 0) {
					uncharged += chunk.length;
					have += chunk.length;
					this.deliveredBytes += chunk.length;
					yield chunk;
					continue;
				}
				if (!options.charge(uncharged + chunk.length)) throw options.onBudgetRefused();
				uncharged = 0;
				have += chunk.length;
				if (have > total) {
					this.#violate("same-chunk");
					throw handshakeViolation();
				}
				if (have < total) {
					this.deliveredBytes += chunk.length;
					yield chunk;
					continue;
				}
				this.state = "waiting-for-slot";
				this.#watch(true);
				if (this.#take() > 0) {
					this.#violate("while-waiting");
					throw handshakeViolation();
				}
				await options.admit(declared);
				if (this.state !== "waiting-for-slot") return;
				if (this.#take() > 0) {
					this.#violate("while-waiting");
					throw handshakeViolation();
				}
				this.state = "decoding";
				this.deliveredBytes += chunk.length;
				yield chunk;
				if (!(await this.#authenticated)) return;
				if (options.frames !== undefined) {
					yield* options.frames.markers();
					return;
				}
				for (;;) {
					const rest = await it.next();
					if (rest.done) return;
					yield rest.value;
				}
			}
		} finally {
			if (this.state !== "authenticated") this.close();
			void Promise.resolve(it.return?.()).catch(() => {});
		}
	}

	close(): void {
		this.#options.frames?.close();
		if (this.state === "authenticated") {
			this.#settle(true);
			return;
		}
		this.#watch(false);
		this.state = "closed";
		this.#settle(false);
	}

	#watch(on: boolean): void {
		if (this.#watching === on) return;
		this.#watching = on;
		this.#options.watch?.(on);
	}

	#take(): number {
		const taken = this.#options.takeQueued();
		this.takenBytes += taken;
		return taken;
	}

	#violate(point: ReaderViolation): void {
		if (this.violation !== undefined) return;
		this.violation = point;
		this.#watch(false);
		this.state = "closed";
		this.#settle(false);
		this.#options.onViolation(point);
	}
}
