import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { AGENT_AFTER_REPLY_READ_BYTES } from "../../src/gateway/agent-gateway.js";
import {
	type HandshakeFinalized,
	type HandshakeRefusal,
	HandshakeRequest,
	type HandshakeRequestDeps,
	type HandshakeTimers,
	type SlotGrantLike,
	type SlotRequestLike,
} from "../../src/gateway/handshake-request.js";

interface Seen {
	/** 握手交出的每一块内容的长度。 */
	delivered: number[];
	error: unknown;
	done: boolean;
	slotRequests: number;
	rejected: number;
	refused: HandshakeRefusal[];
	finalized: HandshakeFinalized[];
	request: HandshakeRequest | undefined;
	req: http2.Http2ServerRequest | undefined;
	res: http2.Http2ServerResponse | undefined;
	/** 放行排队中的名额请求。 */
	grant: (() => void) | undefined;
	released: number;
}

export interface FixtureOptions {
	requestMs?: number;
	closeMs?: number;
	now?: () => number;
	/** 授予的名额到期的时刻（不给就用一个较短的默认值）。 */
	grantDeadlineAt?: () => number;
	busy?: boolean;
	/** 计时器（不给就用真实的）。 */
	timers?: HandshakeTimers;
	/** 名额（不给就用测试里手动放行的）。 */
	slots?: HandshakeRequestDeps["slots"];
	/** 每条握手流刚到达时执行（这时还没有开始读）。 */
	onStream?: (req: http2.Http2ServerRequest, res: http2.Http2ServerResponse) => void;
	/** 不读这条流（默认读）。 */
	idle?: boolean;
}

export const flush = (res: http2.Http2ServerResponse): void =>
	(res as unknown as { flushHeaders(): void }).flushHeaders();

export async function startFixture(options: FixtureOptions = {}) {
	const seen: Seen = {
		delivered: [],
		error: undefined,
		done: false,
		slotRequests: 0,
		rejected: 0,
		refused: [],
		finalized: [],
		request: undefined,
		req: undefined,
		res: undefined,
		grant: undefined,
		released: 0,
	};
	const sessions: http2.ClientHttp2Session[] = [];
	const server = http2.createServer((req, res) => {
		if (req.url === "/sibling") {
			res.writeHead(200);
			flush(res);
			req.on("data", (chunk: Buffer) => res.write(chunk));
			return;
		}
		options.onStream?.(req, res);
		const target = req as unknown as {
			iterator: (options?: object) => AsyncIterable<Uint8Array>;
		};
		const original = target.iterator.bind(req);
		const clock = options.now ?? (() => performance.now());
		const request = new HandshakeRequest({
			req,
			res,
			source: "127.0.0.1",
			now: clock,
			timers: options.timers ?? {
				set: (callback, ms) => setTimeout(callback, ms).unref(),
				clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
			},
			requestMs: options.requestMs ?? 5000,
			closeMs: options.closeMs ?? 200,
			afterReplyBytes: AGENT_AFTER_REPLY_READ_BYTES,
			slots: options.slots ?? {
				busy: options.busy ?? false,
				request: (): SlotRequestLike => {
					seen.slotRequests += 1;
					const granted = new Promise<SlotGrantLike>((resolve) => {
						seen.grant = () =>
							resolve({
								deadlineAt: options.grantDeadlineAt?.() ?? clock() + 2000,
								release: () => {
									seen.released += 1;
								},
							});
					});
					return { granted, cancel: () => {} };
				},
			},
			budget: {
				begin: () => true,
				read: () => true,
				reserveDecode: () => true,
				release: () => {},
			},
			body: () => original(),
			reader: {
				readMaxBytes: 1024,
				helloMaxBytes: 512,
				tooLargeMessage: () => "too large",
				helloTooLargeMessage: "too large",
			},
			reject: (r) => {
				seen.rejected += 1;
				if (!r.stream.closed) r.stream.close(http2.constants.NGHTTP2_PROTOCOL_ERROR);
			},
			onRefused: ({ reason }) => seen.refused.push(reason),
			onFinalized: (event) => seen.finalized.push(event),
		});
		seen.request = request;
		seen.req = req;
		seen.res = res;
		if (options.idle) return;
		(async () => {
			try {
				for await (const chunk of request.reader.iterator()) seen.delivered.push(chunk.length);
			} catch (error) {
				seen.error = error;
			}
			seen.done = true;
		})();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const session = http2.connect(`http://127.0.0.1:${port}`);
	session.on("error", () => {});
	sessions.push(session);

	const open = (path: string, headers: Record<string, string> = {}) => {
		const stream = session.request({ ":method": "POST", ":path": path, ...headers });
		stream.on("error", () => {});
		return stream;
	};
	return {
		seen,
		session,
		/** 握手流：丢弃收到的数据，记下响应头、尾部和关闭码。 */
		openHello(grpc = true) {
			const stream = open("/hello", grpc ? { "content-type": "application/grpc" } : {});
			const result = {
				stream,
				status: undefined as string | undefined,
				message: undefined as string | undefined,
				rst: undefined as number | undefined,
				closed: false,
			};
			const read = (headers: Record<string, unknown>) => {
				if (headers["grpc-status"] !== undefined) {
					result.status = String(headers["grpc-status"]);
					result.message = decodeURIComponent(String(headers["grpc-message"] ?? ""));
				}
			};
			stream.on("response", read);
			stream.on("trailers", read);
			stream.on("close", () => {
				result.closed = true;
				result.rst = stream.rstCode;
			});
			stream.resume();
			return result;
		},
		openSibling() {
			const stream = open("/sibling");
			const echoed: Buffer[] = [];
			stream.on("data", (chunk: Buffer) => echoed.push(chunk));
			return { stream, echoed };
		},
		async close() {
			for (const s of sessions) s.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
