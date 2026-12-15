// 处理 Agent 握手请求。
import http2 from "node:http2";
import { Code, ConnectError } from "@connectrpc/connect";
import { HANDSHAKE_BUSY_MESSAGE } from "../db/engine-waits.js";
import { EnvelopeGuard, type EnvelopeGuardOptions } from "./envelope-guard.js";
import { FramedHelloReader, type FramedHelloReaderOptions } from "./framed-hello-reader.js";

export interface HandshakeTimers {
	set(callback: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

export interface SlotGrantLike {
	readonly deadlineAt: number;
	release(): void;
}

export interface SlotRequestLike {
	readonly granted: Promise<SlotGrantLike>;
	cancel(): void;
}

interface SlotsLike {
	readonly busy: boolean;
	request(request: { source: string; size: number; deadlineAt: number }): SlotRequestLike;
}

interface BudgetStreamLike {
	begin(declared: number): boolean;
	read(bytes: number): boolean;
	reserveDecode(size: number): boolean;
	release(): void;
}

export type FinalizeReason = "expired" | "violation" | "refused" | "closed";

/**
 * 握手没完成的原因（写进日志的那一个）：
 *
 * - `auth_slots_full`：认证名额已满（`AuthSlots.busy`），握手一进来就被拒（#1358）；
 * - `connection_budget_full`：这条流占用的（读流的、解码的）内存预算不够；
 * - `request_expired`、`auth_expired`：没在时限内完成握手。
 *
 * 认证名额与解码预算都回「控制面暂时繁忙」，但它们是两回事，分开记才看得出是哪一处（#1358）。
 */
export type HandshakeRefusal =
	| "auth_slots_full"
	| "connection_budget_full"
	| "request_expired"
	| "auth_expired";

/**
 * 「握手被拒」写进错误 trailer（gRPC metadata）的头，值是 {@link HandshakeRefusal}（#1358）。
 *
 * 握手被拒和进了控制面之后才忙回的是同一个 code、同一句话；带上这个头，客户端（假 Agent 的重试）才认得出
 * 是握手阶段的拒绝。只是附加信息：不改变状态码和那句话，不认识这个头的客户端照旧按 code/message 处理。
 */
export const BUSY_REFUSAL_HEADER = "sfly-handshake-refusal";

/** 握手结束时这条流上实际发生的事。 */
export type ResponseOutcome =
	| "unavailable-written"
	| "stream-closed"
	| "write-failed"
	| "already-gone"
	| "not-written";

export interface HandshakeFinalized {
	source: string;
	reason: FinalizeReason;
	response: ResponseOutcome;
}

class InvalidHandshake extends Error {
	readonly code = "INVALID_HANDSHAKE";
}

export interface HandshakeRequestDeps {
	req: http2.Http2ServerRequest;
	res: http2.Http2ServerResponse;
	source: string;
	now: () => number;
	timers: HandshakeTimers;
	requestMs: number;
	closeMs: number;
	slots: SlotsLike;
	budget: BudgetStreamLike;
	body: () => AsyncIterable<Uint8Array>;
	reader: Pick<
		FramedHelloReaderOptions,
		"readMaxBytes" | "helloMaxBytes" | "tooLargeMessage" | "helloTooLargeMessage"
	>;
	afterReplyBytes: number;
	/** 认证之后按消息读这条流（不给就不读，连接库自己读）。 */
	frames?: Omit<EnvelopeGuardOptions, "stream">;
	reject: (req: http2.Http2ServerRequest, source: string, reason: unknown) => void;
	onRefused?: (event: { source: string; reason: HandshakeRefusal }) => void;
	/** 握手结束时恰好调用一次，带着这条流上实际发生的事。 */
	onFinalized?: (event: HandshakeFinalized) => void;
}

const aborted = () => new ConnectError("handshake ended", Code.Aborted);

export class HandshakeRequest {
	readonly controller = new AbortController();
	readonly reader: FramedHelloReader;
	readonly guard: EnvelopeGuard | undefined;
	readonly deadlineAt: number;
	settled = false;
	/** 握手自己有没有、怎样结束了这条流的响应；没结束时是 undefined。 */
	response: ResponseOutcome | undefined;
	authRunning = false;
	authenticated = false;
	readonly #deps: HandshakeRequestDeps;
	#requestTimer: unknown;
	#authTimer: unknown;
	#slotRequest: SlotRequestLike | undefined;
	#grant: SlotGrantLike | undefined;
	#budgetReleased = false;
	#onReadable = () => this.reader.onArrival();
	#afterListener: (() => void) | undefined;

	constructor(deps: HandshakeRequestDeps) {
		this.#deps = deps;
		this.deadlineAt = deps.now() + deps.requestMs;
		this.guard =
			deps.frames === undefined
				? undefined
				: new EnvelopeGuard({ ...deps.frames, stream: deps.req });
		this.reader = new FramedHelloReader({
			source: deps.body,
			...deps.reader,
			frames: this.guard,
			begin: (declared) => deps.budget.begin(declared),
			charge: (bytes) => deps.budget.read(bytes),
			admit: (size) => this.#admit(size),
			takeQueued: () => this.#readQueued(),
			watch: (on) => {
				if (on) deps.req.on("readable", this.#onReadable);
				else deps.req.off("readable", this.#onReadable);
			},
			onViolation: () => this.finalize("violation"),
			onBudgetRefused: () => {
				this.finalize("refused", "connection_budget_full");
				return new ConnectError(HANDSHAKE_BUSY_MESSAGE, Code.Unavailable);
			},
		});
		this.#requestTimer = deps.timers.set(() => this.#expire("request_expired"), deps.requestMs);
		deps.req.stream.once("close", () => this.finalize("closed"));
	}

	get signal(): AbortSignal {
		return this.controller.signal;
	}

	get grantDeadlineAt(): number | undefined {
		return this.#grant?.deadlineAt;
	}

	beginAuth(): number {
		this.authRunning = true;
		const grant = this.#grant;
		return Math.min(grant?.deadlineAt ?? this.deadlineAt, this.deadlineAt);
	}

	endAuth(): void {
		this.authRunning = false;
		this.controller.abort();
		this.#releaseAdmission();
		// 没通过：回复由连接库写（或握手自己已经回复了），写出去、请求关闭之前再来的字节同样不留着。
		if (!this.authenticated) this.#watchAfterReply();
	}

	markAuthenticated(): boolean {
		if (this.settled) return false;
		const now = this.#deps.now();
		if (now >= this.deadlineAt) {
			this.#expire("request_expired");
			return false;
		}
		const grantDeadlineAt = this.#grant?.deadlineAt;
		if (grantDeadlineAt !== undefined && now >= grantDeadlineAt) {
			this.#expire("auth_expired");
			return false;
		}
		if (!this.reader.markAuthenticated()) return false;
		this.authenticated = true;
		this.#clearTimers();
		this.controller.abort();
		return true;
	}

	/** 连接库把响应写到这条流上：握手已经自己回复了这条流时，之后的写入失败不再当作新的失败。 */
	async deliver(write: () => Promise<void>): Promise<void> {
		if (this.response !== undefined && this.response !== "not-written") return;
		try {
			await write();
		} catch (error) {
			if (this.response !== undefined && this.response !== "not-written") return;
			throw error;
		}
	}

	finalize(reason: FinalizeReason, refusal?: HandshakeRefusal): void {
		if (this.settled) return;
		this.settled = true;
		this.#clearTimers();
		let response: ResponseOutcome = "not-written";
		if (reason === "violation") {
			this.#deps.reject(this.#deps.req, this.#deps.source, new InvalidHandshake());
			response = "stream-closed";
		} else if (reason === "closed") {
			response = "already-gone";
		} else if (reason === "expired") {
			response = this.#respondUnavailable();
		}
		this.response = response;
		if (refusal !== undefined && response !== "already-gone") {
			this.#deps.onRefused?.({ source: this.#deps.source, reason: refusal });
		}
		this.controller.abort();
		this.#slotRequest?.cancel();
		this.reader.close();
		if (reason === "refused" || reason === "expired") this.#watchAfterReply();
		if (!this.authRunning) this.#releaseAdmission();
		this.#deps.onFinalized?.({ source: this.#deps.source, reason, response });
	}

	#readQueued(): number {
		const chunk: unknown = this.#deps.req.read();
		return chunk instanceof Uint8Array ? chunk.length : 0;
	}

	/** 回复已经写（或在写）、这个请求还没关：这期间到的字节不留着。 */
	#watchAfterReply(): void {
		const { req, source } = this.#deps;
		if (req.stream.destroyed || req.stream.closed || this.#afterListener !== undefined) return;
		let allowed = Math.min(
			this.reader.unread ?? Number.POSITIVE_INFINITY,
			this.#deps.afterReplyBytes,
		);
		const stop = () => {
			req.off("readable", listener);
			req.stream.off("close", stop);
			this.#afterListener = undefined;
		};
		const listener = () => {
			for (let taken = this.#readQueued(); taken > 0; taken = this.#readQueued()) allowed -= taken;
			if (allowed >= 0) return;
			stop();
			this.#deps.reject(req, source, new InvalidHandshake());
		};
		this.#afterListener = stop;
		req.on("readable", listener);
		req.stream.once("close", stop);
		listener();
	}

	#expire(refusal: HandshakeRefusal): void {
		if (this.settled || this.authenticated) return;
		this.finalize("expired", refusal);
	}

	async #admit(size: number): Promise<void> {
		if (this.settled) throw aborted();
		// 认证名额满了：不排队，直接拒绝（#1358：这一条与下面的解码预算分开记）。
		if (this.#deps.slots.busy) this.#refuseBusy("auth_slots_full");
		const request = this.#deps.slots.request({
			source: this.#deps.source,
			size,
			deadlineAt: this.deadlineAt,
		});
		this.#slotRequest = request;
		let grant: SlotGrantLike;
		try {
			grant = await request.granted;
		} catch {
			throw aborted();
		}
		this.#grant = grant;
		if (this.settled) {
			this.#releaseAdmission();
			throw aborted();
		}
		this.#authTimer = this.#deps.timers.set(
			() => this.#expire("auth_expired"),
			Math.max(0, grant.deadlineAt - this.#deps.now()),
		);
		if (!this.#deps.budget.reserveDecode(size)) this.#refuseBusy("connection_budget_full");
	}

	#refuseBusy(reason: HandshakeRefusal): never {
		this.finalize("refused", reason);
		// 带上拒绝原因（#1358）：握手被拒和控制面进来之后才忙（`agent-gateway.ts` 里认证、登记时数据库忙）回的是
		// 同一个 code 和同一句话，客户端分不出来——假 Agent 只该对前者退避重试，后者要立刻报错。
		throw new ConnectError(
			HANDSHAKE_BUSY_MESSAGE,
			Code.Unavailable,
			new Headers({ [BUSY_REFUSAL_HEADER]: reason }),
		);
	}

	#clearTimers(): void {
		if (this.#requestTimer !== undefined) this.#deps.timers.clear(this.#requestTimer);
		if (this.#authTimer !== undefined) this.#deps.timers.clear(this.#authTimer);
		this.#requestTimer = undefined;
		this.#authTimer = undefined;
	}

	#releaseAdmission(): void {
		if (!this.#budgetReleased) {
			this.#budgetReleased = true;
			this.#deps.budget.release();
		}
		const grant = this.#grant;
		this.#grant = undefined;
		grant?.release();
	}

	#respondUnavailable(): ResponseOutcome {
		const { req, res, closeMs, timers } = this.#deps;
		const stream = req.stream;
		if (stream.destroyed || stream.closed) return "already-gone";
		let failed = false;
		const grpc = String(req.headers["content-type"] ?? "").startsWith("application/grpc");
		const plain = !String(req.headers["content-type"] ?? "").startsWith("application/grpc-web");
		if (!res.headersSent && !res.writableEnded && grpc && plain) {
			try {
				res.writeHead(200, {
					"content-type": "application/grpc",
					"grpc-status": String(Code.Unavailable),
					"grpc-message": encodeURIComponent(HANDSHAKE_BUSY_MESSAGE),
				});
				res.end();
				const done = timers.set(() => this.#closeStream(http2.constants.NGHTTP2_CANCEL), closeMs);
				stream.once("finish", () => {
					timers.clear(done);
					this.#closeStream(http2.constants.NGHTTP2_NO_ERROR);
				});
				return "unavailable-written";
			} catch {
				// 写不出去：只能关流。
				failed = true;
			}
		}
		this.#closeStream(http2.constants.NGHTTP2_CANCEL);
		return failed ? "write-failed" : "stream-closed";
	}

	#closeStream(code: number): void {
		const stream = this.#deps.req.stream;
		if (stream.destroyed || stream.closed) return;
		try {
			stream.close(code);
		} catch {
			stream.destroy();
		}
	}
}
