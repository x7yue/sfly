// 握手之后：自己按消息边界读请求流，收齐一条再交给连接库。
import type { Readable } from "node:stream";
import { finished } from "node:stream";
import { Code, ConnectError } from "@connectrpc/connect";
import type { InputRegistry, RegistryOwner } from "./input-registry.js";

const HEADER_BYTES = 5;
const READ_BYTES = 16 * 1024;
const CALLBACK_BYTES = 64 * 1024;
const CALLBACK_FRAMES = 64;
/**
 * 常见标志字节的标记各做一份，反复交出去：连接库只从里面复制，不改写也不留着它。别的标志字节每次新做一份。
 */
const MARKERS: readonly Uint8Array[] = [Buffer.from([0, 0, 0, 0, 0]), Buffer.from([1, 0, 0, 0, 0])];
const marker = (flag: number): Uint8Array => MARKERS[flag] ?? Buffer.from([flag, 0, 0, 0, 0]);
const EMPTY = Buffer.alloc(0);
const SETTLED: Promise<void> = Promise.resolve();

export type SettleReason = "processed" | "failed" | "ended" | "refused";

type GuardStep = "void" | "return";

/** 只观察，不改变读取的结果。 */
interface GuardObserver {
	read?(event: { requested: number; available: number; received: number }): void;
	deferred?(event: { available: number }): void;
	frame?(claim: FrameClaim): void;
	step?(step: GuardStep, claim: FrameClaim): void;
	settled?(claim: FrameClaim, reason: SettleReason): void;
}

export type ClaimState = "header" | "payload" | "complete" | "settled";

/** 一条消息从第一个字节起的记账；收齐之后也带着这条消息的内容。 */
export class FrameClaim implements RegistryOwner {
	flag = 0;
	declared = 0;
	/** 收齐之后才有内容。 */
	payload: Buffer = EMPTY;
	/** 登记表记在这里（只给登记表用）。 */
	inputRegistry: InputRegistry | undefined = undefined;
	inputBytes = 0;
	state: ClaimState = "header";
	reason: SettleReason | undefined;
	/** 已经作废：对应的标记到了也不交付。 */
	voided = false;
	#done: Promise<void> | undefined;
	#finish: (() => void) | undefined;

	constructor(readonly seq: number) {}

	get settled(): boolean {
		return this.state === "settled";
	}

	/** 结清时兑现；有人要等时才建。 */
	get done(): Promise<void> {
		if (this.settled) return SETTLED;
		this.#done ??= new Promise<void>((resolve) => {
			this.#finish = resolve;
		});
		return this.#done;
	}

	/** 只给守卫用。 */
	resolve(): void {
		this.#finish?.();
	}
}

export interface EnvelopeGuardOptions {
	stream: Readable;
	readMaxBytes: number;
	tooLargeMessage: (size: number, limit: number) => string;
	registry: InputRegistry;
	readBytes?: number;
	callbackBytes?: number;
	callbackFrames?: number;
	/** 让出一轮事件循环后再继续（默认 `setImmediate`）。 */
	defer?: (callback: () => void) => void;
	observer?: GuardObserver;
}

type Outcome = FrameClaim | "blocked" | "budget";

const incompleteEnvelope = () =>
	new ConnectError("protocol error: incomplete envelope", Code.InvalidArgument);

export class EnvelopeGuard {
	readonly #options: EnvelopeGuardOptions;
	readonly #header = Buffer.alloc(HEADER_BYTES);
	readonly #queue: FrameClaim[] = [];
	readonly #readBytes: number;
	readonly #callbackBytes: number;
	readonly #callbackFrames: number;
	#headerGot = 0;
	#claim: FrameClaim | undefined;
	#payload: Buffer | undefined;
	#payloadGot = 0;
	#seq = 0;
	#closed = false;
	#end: { error: Error | undefined } | undefined;
	#notified = false;
	#waiter: (() => void) | undefined;
	/** 这次唤醒里还能读的字节数和还能交出的条数：让出回来或等到新数据时重新给。 */
	#bytesLeft: number;
	#framesLeft: number;
	#stopWatching: (() => void) | undefined;

	constructor(options: EnvelopeGuardOptions) {
		this.#options = options;
		this.#readBytes = options.readBytes ?? READ_BYTES;
		this.#callbackBytes = options.callbackBytes ?? CALLBACK_BYTES;
		this.#callbackFrames = options.callbackFrames ?? CALLBACK_FRAMES;
		this.#bytesLeft = this.#callbackBytes;
		this.#framesLeft = this.#callbackFrames;
	}

	get closed(): boolean {
		return this.#closed;
	}

	/** 交给连接库的标记：原标志字节、长度 0。每收齐一条消息交一个，下一条要等这一条结清之后才开始读。 */
	async *markers(): AsyncGenerator<Uint8Array> {
		this.#watch();
		try {
			for (;;) {
				const first = this.#drain();
				const claim = typeof first === "object" ? first : await this.#receive(first);
				if (claim === undefined) return;
				this.#queue.push(claim);
				this.#options.observer?.frame?.(claim);
				yield marker(claim.flag);
				if (!claim.settled) await claim.done;
				if (this.#closed) {
					if (this.#end?.error) throw this.#end.error;
					return;
				}
			}
		} finally {
			this.close();
		}
	}

	/** 取走与刚收到的标记对应的那一条（先到先配）。 */
	take(): FrameClaim {
		const claim = this.#queue.shift();
		if (claim === undefined) throw new Error("no frame is waiting");
		return claim;
	}

	/** 这一条消息的任何出口都经过这里；重复调用没有效果。 */
	settle(claim: FrameClaim, reason: SettleReason): void {
		if (claim.settled) return;
		const observer = this.#options.observer;
		claim.state = "settled";
		claim.reason = reason;
		if (this.#queue.includes(claim)) {
			claim.voided = true;
			observer?.step?.("void", claim);
		}
		if (this.#options.registry.release(claim)) observer?.step?.("return", claim);
		if (claim === this.#claim) this.#reset();
		claim.resolve();
		observer?.settled?.(claim, reason);
	}

	/** 连接或请求结束：还没结清的都结清。 */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		if (this.#claim !== undefined) this.settle(this.#claim, "ended");
		for (const queued of this.#queue) this.settle(queued, "ended");
		this.#stopWatching?.();
		this.#stopWatching = undefined;
		this.#notify();
	}

	#watch(): void {
		const stream = this.#options.stream;
		const notify = () => this.#notify();
		stream.on("readable", notify);
		const stop = finished(stream, { writable: false }, (error) => {
			this.#end = { error: error ?? undefined };
			this.#notify();
		});
		this.#stopWatching = () => {
			stream.off("readable", notify);
			stop();
		};
		if (this.#closed) this.#stopWatching();
	}

	/** 接着 `markers()` 里那次没读到整条的读取，往下等、往下读。 */
	async #receive(first: "blocked" | "budget"): Promise<FrameClaim | undefined> {
		let outcome: Outcome = first;
		for (;;) {
			if (typeof outcome === "object") return outcome;
			if (outcome === "budget") await this.#turn();
			else {
				if (this.#closed || this.#end !== undefined) return this.#finish();
				await this.#wait();
			}
			outcome = this.#drain();
		}
	}

	#finish(): undefined {
		const error = this.#end?.error;
		if (error !== undefined) throw error;
		if (this.#closed) throw new ConnectError("stream closed", Code.Aborted);
		// 连接库只在还有没处理的字节时报「信封不完整」：头收齐、载荷一个字节也没到就结束，和边界上结束一样是正常结束。
		const waiting = this.#claim;
		if (waiting === undefined || (waiting.state === "payload" && this.#payloadGot === 0)) {
			return undefined;
		}
		throw incompleteEnvelope();
	}

	#drain(): Outcome {
		const stream = this.#options.stream;
		const observer = this.#options.observer;
		for (;;) {
			if (this.#closed) return "blocked";
			let available = stream.readableLength;
			if (available === 0) {
				stream.read(0);
				available = stream.readableLength;
				if (available === 0) return "blocked";
			}
			if (this.#framesLeft === 0 || this.#bytesLeft === 0) {
				observer?.deferred?.({ available });
				return "budget";
			}
			const claim = this.#claim ?? this.#begin();
			const want =
				claim.state === "header"
					? HEADER_BYTES - this.#headerGot
					: claim.declared - this.#payloadGot;
			const size = Math.min(available, this.#readBytes, want, this.#bytesLeft);
			const chunk = stream.read(size) as Buffer | null;
			if (chunk === null) return "blocked";
			this.#bytesLeft -= chunk.length;
			observer?.read?.({ requested: size, available, received: chunk.length });
			const complete = this.#absorb(claim, chunk);
			if (complete !== undefined) {
				this.#framesLeft -= 1;
				return complete;
			}
		}
	}

	#begin(): FrameClaim {
		const claim = new FrameClaim(++this.#seq);
		this.#claim = claim;
		return claim;
	}

	#absorb(claim: FrameClaim, chunk: Buffer): FrameClaim | undefined {
		if (claim.state === "header") {
			chunk.copy(this.#header, this.#headerGot);
			this.#headerGot += chunk.length;
			if (this.#headerGot < HEADER_BYTES) return undefined;
			claim.flag = this.#header[0] as number;
			claim.declared = this.#header.readUInt32BE(1);
			const { readMaxBytes, tooLargeMessage, registry } = this.#options;
			if (claim.declared > readMaxBytes) {
				this.settle(claim, "refused");
				throw new ConnectError(
					tooLargeMessage(claim.declared, readMaxBytes),
					Code.ResourceExhausted,
				);
			}
			this.#payload = registry.acquire(claim, claim.declared);
			this.#payloadGot = 0;
			claim.state = "payload";
		} else {
			chunk.copy(this.#payload as Buffer, this.#payloadGot);
			this.#payloadGot += chunk.length;
		}
		if (this.#payloadGot < claim.declared) return undefined;
		claim.payload = this.#payload as Buffer;
		claim.state = "complete";
		this.#reset();
		return claim;
	}

	#reset(): void {
		this.#claim = undefined;
		this.#payload = undefined;
		this.#headerGot = 0;
		this.#payloadGot = 0;
	}

	#notify(): void {
		const waiter = this.#waiter;
		if (waiter === undefined) {
			this.#notified = true;
			return;
		}
		this.#waiter = undefined;
		waiter();
	}

	async #wait(): Promise<void> {
		if (this.#notified) {
			this.#notified = false;
			return;
		}
		await new Promise<void>((resolve) => {
			this.#waiter = resolve;
		});
		this.#refill();
	}

	async #turn(): Promise<void> {
		const defer = this.#options.defer ?? setImmediate;
		await new Promise<void>((resolve) => defer(resolve));
		this.#refill();
	}

	#refill(): void {
		this.#bytesLeft = this.#callbackBytes;
		this.#framesLeft = this.#callbackFrames;
	}
}
