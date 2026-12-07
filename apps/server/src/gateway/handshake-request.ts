// 处理 Agent 握手请求。
import http2 from "node:http2";
import { Code, ConnectError } from "@connectrpc/connect";
import { HANDSHAKE_BUSY_MESSAGE } from "../db/engine-waits.js";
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

export interface SlotsLike {
	request(request: { source: string; size: number; deadlineAt: number }): SlotRequestLike;
}

export interface BudgetStreamLike {
	begin(declared: number): boolean;
	read(bytes: number): boolean;
	reserveDecode(size: number): boolean;
	release(): void;
}

export type FinalizeReason = "expired" | "violation" | "refused" | "closed";

export type HandshakeRefusal = "connection_budget_full" | "request_expired" | "auth_expired";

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
	reject: (req: http2.Http2ServerRequest, source: string, reason: unknown) => void;
	onRefused?: (event: { source: string; reason: HandshakeRefusal }) => void;
}

const aborted = () => new ConnectError("handshake ended", Code.Aborted);

export class HandshakeRequest {
	readonly controller = new AbortController();
	readonly reader: FramedHelloReader;
	readonly deadlineAt: number;
	settled = false;
	authRunning = false;
	authenticated = false;
	readonly #deps: HandshakeRequestDeps;
	#requestTimer: unknown;
	#authTimer: unknown;
	#slotRequest: SlotRequestLike | undefined;
	#grant: SlotGrantLike | undefined;
	#budgetReleased = false;

	constructor(deps: HandshakeRequestDeps) {
		this.#deps = deps;
		this.deadlineAt = deps.now() + deps.requestMs;
		this.reader = new FramedHelloReader({
			source: deps.body,
			...deps.reader,
			begin: (declared) => deps.budget.begin(declared),
			charge: (bytes) => deps.budget.read(bytes),
			admit: (size) => this.#admit(size),
			queuedBytes: () => deps.req.readableLength,
			onViolation: () => this.finalize("violation"),
			onBudgetRefused: () => {
				deps.onRefused?.({ source: deps.source, reason: "connection_budget_full" });
				this.finalize("refused");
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
		this.#releaseAdmission();
	}

	markAuthenticated(): boolean {
		if (this.settled) return false;
		if (this.#deps.now() >= this.deadlineAt) {
			this.#expire("request_expired");
			return false;
		}
		if (!this.reader.markAuthenticated()) return false;
		this.authenticated = true;
		this.#clearTimers();
		return true;
	}

	finalize(reason: FinalizeReason): void {
		if (this.settled) return;
		this.settled = true;
		this.#clearTimers();
		if (reason === "violation") {
			this.#deps.reject(this.#deps.req, this.#deps.source, new InvalidHandshake());
		} else if (reason === "expired") {
			this.#respondUnavailable();
		}
		this.controller.abort();
		this.#slotRequest?.cancel();
		this.reader.close();
		if (!this.authRunning) this.#releaseAdmission();
	}

	#expire(refusal: HandshakeRefusal): void {
		if (this.settled || this.authenticated) return;
		this.#deps.onRefused?.({ source: this.#deps.source, reason: refusal });
		this.finalize("expired");
	}

	async #admit(size: number): Promise<void> {
		if (this.settled) throw aborted();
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
		if (!this.#deps.budget.reserveDecode(size)) {
			this.#deps.onRefused?.({ source: this.#deps.source, reason: "connection_budget_full" });
			this.finalize("refused");
			throw new ConnectError(HANDSHAKE_BUSY_MESSAGE, Code.Unavailable);
		}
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

	#respondUnavailable(): void {
		const { req, res, closeMs, timers } = this.#deps;
		const stream = req.stream;
		if (stream.destroyed || stream.closed) return;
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
				return;
			} catch {
				// 写不出去：只能关流。
			}
		}
		this.#closeStream(http2.constants.NGHTTP2_CANCEL);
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
