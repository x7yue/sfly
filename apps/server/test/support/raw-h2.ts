import http2 from "node:http2";
import net from "node:net";
import { vi } from "vitest";

/**
 * 手写的 h2c 客户端（不经过 Node 的客户端库）：测试要自己决定什么时候确认对端的设置、一次发多少、发多小的数据，
 * 客户端库替我们排队、合并这些，看不到服务端真正收到什么。
 */

const PREFACE = "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n";
const DATA = 0;
const HEADERS = 1;
const RST_STREAM = 3;
const SETTINGS = 4;
const PING = 6;
const GOAWAY = 7;
const MAX_CONCURRENT_STREAMS = 3;
const MAX_FRAME_BODY = 16384;

const SESSION_PATH = "/sfly.agent.v1.AgentGateway/Session";

const frameHeader = (length: number, type: number, flags: number, id: number): Buffer => {
	const bytes = Buffer.alloc(9);
	bytes.writeUIntBE(length, 0, 3);
	bytes[3] = type;
	bytes[4] = flags;
	bytes.writeUInt32BE(id, 5);
	return bytes;
};

/** 不进索引的字面量头（名字、值都不超过 126 个字符）。 */
const literal = (name: string, value: string): Buffer =>
	Buffer.concat([
		Buffer.from([0, name.length]),
		Buffer.from(name),
		Buffer.from([value.length]),
		Buffer.from(value),
	]);

interface RequestOptions {
	path?: string;
	headers?: Record<string, string>;
	/** 请求一发出就结束（没有内容）。 */
	endStream?: boolean;
}

export class RawH2 {
	readonly socket: net.Socket;
	/** 服务端每个设置里的「同时处理的请求数」（按到达顺序）。 */
	readonly concurrency: number[] = [];
	/** 服务端结束过的请求和错误码。 */
	readonly resets = new Map<number, number>();
	/** 每个请求上服务端发来的内容的字节数。 */
	readonly served = new Map<number, number>();
	/** 服务端回复过头部的请求。 */
	readonly answered = new Set<number>();
	/** 是否确认服务端发来的设置（可以随时改）。 */
	autoAck: boolean;
	goaway = false;
	closed = false;
	readonly closedPromise: Promise<void>;
	#buffer = Buffer.alloc(0);

	private constructor(socket: net.Socket, autoAck: boolean) {
		this.socket = socket;
		this.autoAck = autoAck;
		this.closedPromise = new Promise<void>((resolve) => {
			socket.once("close", () => {
				this.closed = true;
				resolve();
			});
		});
		socket.on("error", () => {});
		socket.on("data", (chunk: Buffer) => this.#parse(chunk));
	}

	static async connect(
		port: number,
		options: { localAddress?: string; host?: string; autoAck?: boolean } = {},
	): Promise<RawH2> {
		const socket = net.connect({
			port,
			host: options.host ?? "127.0.0.1",
			...(options.localAddress === undefined ? {} : { localAddress: options.localAddress }),
		});
		socket.setNoDelay(true);
		const raw = new RawH2(socket, options.autoAck ?? true);
		await new Promise<void>((resolve, reject) => {
			socket.once("connect", resolve);
			socket.once("error", reject);
		});
		raw.write(Buffer.concat([Buffer.from(PREFACE), frameHeader(0, SETTINGS, 0, 0)]));
		return raw;
	}

	write(bytes: Buffer): void {
		if (!this.closed && !this.socket.destroyed) this.socket.write(bytes);
	}

	/** 确认服务端发来的设置。 */
	ackSettings(): void {
		this.write(frameHeader(0, SETTINGS, 1, 0));
	}

	/** 开一个请求（只发头部）。 */
	request(id: number, options: RequestOptions = {}): void {
		const block = Buffer.concat([
			Buffer.from([0x83, 0x86]),
			literal(":path", options.path ?? SESSION_PATH),
			literal(":authority", "localhost"),
			literal("content-type", "application/grpc"),
			literal("te", "trailers"),
			...Object.entries(options.headers ?? {}).map(([name, value]) => literal(name, value)),
		]);
		this.write(
			Buffer.concat([frameHeader(block.length, HEADERS, options.endStream ? 0x5 : 0x4, id), block]),
		);
	}

	/** 在一个请求上发内容（超过一个包的上限的拆成几个）；`end` 是最后一个包带结束标记。 */
	send(id: number, body: Buffer, end = false): void {
		if (body.length === 0) {
			this.write(frameHeader(0, DATA, end ? 1 : 0, id));
			return;
		}
		const parts: Buffer[] = [];
		for (let at = 0; at < body.length; at += MAX_FRAME_BODY) {
			const piece = body.subarray(at, Math.min(body.length, at + MAX_FRAME_BODY));
			const last = at + MAX_FRAME_BODY >= body.length;
			parts.push(frameHeader(piece.length, DATA, end && last ? 1 : 0, id), piece);
		}
		this.write(Buffer.concat(parts));
	}

	ping(): void {
		this.write(Buffer.concat([frameHeader(8, PING, 0, 0), Buffer.alloc(8)]));
	}

	/** 间隔着发一批批一个字节的包，连接关了就停。 */
	async trickle(
		id: number,
		options: { batches: number; perBatch: number; intervalMs: number },
	): Promise<void> {
		const one = Buffer.concat([frameHeader(1, DATA, 0, id), Buffer.from([1])]);
		const batch = Buffer.concat(Array.from({ length: options.perBatch }, () => one));
		for (let i = 0; i < options.batches && !this.closed; i++) {
			this.write(batch);
			await new Promise((resolve) => setTimeout(resolve, options.intervalMs));
		}
	}

	/** 这个请求被服务端结束了（或者整条连接已经没了）。 */
	ended(id: number): boolean {
		return this.closed || this.resets.has(id);
	}

	close(): void {
		this.socket.destroy();
	}

	#parse(chunk: Buffer): void {
		this.#buffer = Buffer.concat([this.#buffer, chunk]);
		while (this.#buffer.length >= 9) {
			const length = this.#buffer.readUIntBE(0, 3);
			if (this.#buffer.length < 9 + length) return;
			const type = this.#buffer[3] as number;
			const flags = this.#buffer[4] as number;
			const id = this.#buffer.readUInt32BE(5) & 0x7fffffff;
			const body = this.#buffer.subarray(9, 9 + length);
			this.#buffer = this.#buffer.subarray(9 + length);
			if (type === SETTINGS && (flags & 1) === 0) {
				for (let at = 0; at + 6 <= body.length; at += 6) {
					if (body.readUInt16BE(at) === MAX_CONCURRENT_STREAMS) {
						this.concurrency.push(body.readUInt32BE(at + 2));
					}
				}
				if (this.autoAck) this.ackSettings();
			} else if (type === RST_STREAM) {
				this.resets.set(id, body.readUInt32BE(0));
			} else if (type === GOAWAY) {
				this.goaway = true;
			} else if (type === HEADERS) {
				this.answered.add(id);
			} else if (type === DATA) {
				this.served.set(id, (this.served.get(id) ?? 0) + length);
			}
		}
	}
}

/** 服务端对一条请求的特殊处理（由请求头里的标记决定，只用于测试）。 */
export const TEST_STALL = "x-test-stall";
export const TEST_WRITE_FAILS = "x-test-write-fails";

/**
 * 在网关背后看服务端：记下它收到的每一条请求和每一条连接，数服务端手里还有多少没处理的字节；
 * 请求头带 {@link TEST_STALL} 的，回复写出去的调用不真正写、也不完成（造「回复发不出去」）；
 * 带 {@link TEST_WRITE_FAILS} 的，写回复的第一步就抛错。必须在启动网关之前调用，`restore()` 还原。
 */
export function watchServer() {
	const requests: http2.Http2ServerRequest[] = [];
	const sessions: http2.ServerHttp2Session[] = [];
	const original = http2.createServer;
	const spy = vi.spyOn(http2, "createServer").mockImplementation(((
		options: http2.ServerOptions,
		handler?: (req: http2.Http2ServerRequest, res: http2.Http2ServerResponse) => void,
	) => {
		const server = original(options, (req, res) => {
			requests.push(req);
			if (req.headers[TEST_STALL] !== undefined) {
				Object.assign(res, {
					writeHead: () => res,
					write: () => true,
					end: () => res,
					flushHeaders: () => {},
				});
			}
			if (req.headers[TEST_WRITE_FAILS] !== undefined) {
				Object.assign(res, {
					writeHead: () => {
						throw new Error("write failed");
					},
				});
			}
			handler?.(req, res);
		});
		server.on("session", (session) => sessions.push(session));
		return server;
	}) as unknown as typeof http2.createServer);
	return {
		requests,
		sessions,
		/** 服务端手里还没处理的字节（已销毁的请求也数）。 */
		held: () =>
			requests.reduce((sum, req) => sum + req.readableLength + req.stream.readableLength, 0),
		/** 还没结束的请求数。 */
		alive: () => requests.filter((req) => !req.stream.destroyed).length,
		restore: () => spy.mockRestore(),
	};
}
