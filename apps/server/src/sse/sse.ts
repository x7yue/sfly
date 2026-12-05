import {
	CONTROL_PLANE_TIME_EVENT,
	CONTROL_PLANE_TIME_HEADER,
	CONTROL_PLANE_VERSION_HEADER,
} from "@sfly/schema";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Clock } from "../clock.js";
import type { ProjectId } from "../projects/project-id.js";

/** 一条 SSE 消息。data 按 JSON 序列化；id 会成为浏览器重连时的 `Last-Event-ID`。 */
interface SseMessage {
	event: string;
	data: unknown;
	id?: string | number;
}

/** 一条打开的 SSE 流。 */
export interface SseStream {
	send(message: SseMessage): void;
	/** 由服务端结束这条流。 */
	close(): void;
	readonly closed: boolean;
	/** 浏览器重连时带上的最后一条消息 ID（`Last-Event-ID` 请求头）。 */
	readonly lastEventId: string | undefined;
	/**
	 * 写出去的数据还没被对端读走时，等它读走；已经读走或流已经结束时马上完成。一次要写很多条的（补发历史）
	 * 每写一批等一次，慢客户端就不会让整段历史堆在服务端的内存里。
	 */
	drained(): Promise<void>;
}

/**
 * 一条流是谁打开的（访问检查得出的身份，ADR 0029「SSE」）：登录被注销、用户被停用时按它关掉受影响的流。
 * 不带凭据的请求（照旧放行的阶段）没有身份，永远不会被这样关掉。
 */
export interface StreamIdentity {
	userId: string | null;
	/** 登录 Cookie 对应的登录（`logins.id`）；令牌没有。 */
	loginId: string | null;
	/** 令牌的 ID；登录没有。 */
	tokenId: string | null;
	/**
	 * 流在哪个项目里（访问检查得出的，按 ID 定位的流是那个运行、会话、任务所在的项目）；不属于项目的流没有。
	 * 用户被移出这个项目时按它关掉（#499）。
	 */
	project: ProjectId | null;
}

/** setup 里订阅数据源，返回的清理函数在流结束（客户端断开、服务端关闭）时调用一次。 */
type SseSetup = (stream: SseStream) => (() => void) | undefined;

export interface SseOptions {
	/** 控制面时间的来源：每条流在连上时和每次心跳都把它发给页面。 */
	clock: Clock;
	/** 控制面版本：每条流的响应头都带上它（{@link CONTROL_PLANE_VERSION_HEADER}）。 */
	version: string;
	/** 心跳的间隔（带控制面时间，也防止代理断开空闲连接），默认 15 秒。 */
	heartbeatMs?: number;
	/** 建议浏览器断线后多久重连，默认 3 秒。 */
	retryMs?: number;
	/**
	 * 有身份的流登记之后、调用 `setup`（订阅数据源、补发历史）之前，按库里此刻的状态再核对一次它还能不能开（#499）：
	 * 访问检查在请求一开始，到流登记之间还有异步的读库（会话、运行），这段时间里的移出、吊销广播找不到这条流。
	 * 先登记再核对：核对之后的广播能关掉它，核对之前已经提交的修改由核对读到。核对不过或出错都关流，不发任何业务事件。
	 */
	verify?: (identity: StreamIdentity) => Promise<boolean>;
}

/**
 * 控制面的 SSE 推送（运行状态、日志共用）。
 *
 * 用 `registerSse(app, { clock, version })` 创建，路由里 `sse.open(request, reply, setup)` 把请求变成 SSE 流。
 * 每条流在连上时和每次心跳都发一条控制面时间事件（@sfly/schema 的 CONTROL_PLANE_TIME_EVENT）。
 * 控制面关闭时（Fastify preClose）结束所有打开的流，避免长连接拖住 `app.close()`。
 */
export interface Sse {
	open(request: FastifyRequest, reply: FastifyReply, setup: SseSetup): void;
	/** 当前打开的流数量。 */
	readonly size: number;
	/**
	 * 关掉身份满足条件的流（登录被注销、用户被停用、被移出项目），返回关了几条。没有身份的流不会被关。
	 * `predicate` 收到的身份对象，就是 `identities()` 给出的那一个：每条流一个对象，不和别的流共用。
	 */
	closeWhere(predicate: (identity: StreamIdentity) => boolean): number;
	/**
	 * 现在打开着的、有身份的流的身份（不去重）：定期重新检查它们的凭据用。每条流一个身份对象，之后 `closeWhere` 的判断收到的是同一个对象，
	 * 所以拿着这一批对象就能认出「这次检查开始时就开着的流」，不会碰到之后才打开的（#1064）。
	 */
	identities(): StreamIdentity[];
}

export function registerSse(app: FastifyInstance, options: SseOptions): Sse {
	const { clock } = options;
	const heartbeatMs = options.heartbeatMs ?? 15_000;
	const retryMs = options.retryMs ?? 3_000;
	const open = new Map<SseStream, StreamIdentity | null>();

	app.addHook("preClose", (done) => {
		for (const stream of [...open.keys()]) stream.close();
		done();
	});

	return {
		get size() {
			return open.size;
		},
		identities() {
			return [...open.values()].filter((identity): identity is StreamIdentity => identity !== null);
		},
		closeWhere(predicate) {
			let closed = 0;
			for (const [stream, identity] of [...open]) {
				if (identity !== null && predicate(identity)) {
					stream.close();
					closed++;
				}
			}
			return closed;
		},
		open(request, reply, setup) {
			reply.hijack();
			const res = reply.raw;
			const time = () => clock.now().toISOString();
			// hijack 之后 Fastify 不再发送 reply 上已经设置的响应头（例如 onRequest 里设置的跨域头）。
			for (const [name, value] of Object.entries(reply.getHeaders())) {
				if (value !== undefined) res.setHeader(name, value);
			}
			const sendTime = () =>
				res.write(formatMessage({ event: CONTROL_PLANE_TIME_EVENT, data: { time: time() } }));
			let heartbeat: ReturnType<typeof setInterval> | undefined;
			// 响应头在核对（`verify`）通过、紧接着 `setup` 订阅数据源的时候才发：客户端收到响应头就算连上了（API 客户端的
			// `onOpen`），这之后的事件一定送得到。先发响应头再核对的话，核对读库的这段时间里发布的事件（进度、指标增量）
			// 没有订阅，丢了，而客户端以为已经连上（#832：client-events 的偶发；运行页连上时补读的指标序列也会漏掉这段时间的点）。
			// 核对不过、流被关掉时同样先发响应头再结束，和原来一样。
			const start = () => {
				if (heartbeat !== undefined) return;
				res.writeHead(200, {
					[CONTROL_PLANE_TIME_HEADER]: time(),
					[CONTROL_PLANE_VERSION_HEADER]: options.version,
					"content-type": "text/event-stream; charset=utf-8",
					"cache-control": "no-cache, no-transform",
					connection: "keep-alive",
					// 让 nginx 等反向代理不要缓冲。
					"x-accel-buffering": "no",
				});
				res.write(`retry: ${retryMs}\n\n`);
				sendTime();
				heartbeat = setInterval(sendTime, heartbeatMs);
				heartbeat.unref();
			};

			let closed = false;
			let cleanup: (() => void) | undefined;
			const drainWaiters = new Set<() => void>();
			const releaseWaiters = () => {
				for (const release of [...drainWaiters]) release();
				drainWaiters.clear();
			};
			res.on("drain", releaseWaiters);

			const finish = () => {
				if (closed) return;
				closed = true;
				clearInterval(heartbeat);
				open.delete(stream);
				cleanup?.();
				releaseWaiters();
			};
			const lastEventId = request.headers["last-event-id"];
			const stream: SseStream = {
				get closed() {
					return closed;
				},
				lastEventId: typeof lastEventId === "string" ? lastEventId : undefined,
				send(message) {
					if (closed) return;
					res.write(formatMessage(message));
				},
				close() {
					if (closed) return;
					start();
					finish();
					res.end();
				},
				drained() {
					if (closed || !res.writableNeedDrain) return Promise.resolve();
					return new Promise<void>((resolve) => {
						drainWaiters.add(resolve);
					});
				},
			};
			const { access } = request;
			open.set(
				stream,
				access
					? {
							userId: access.userId,
							loginId: access.loginId,
							tokenId: access.tokenId,
							project: access.project,
						}
					: null,
			);
			res.on("close", finish);
			const identity = open.get(stream) ?? null;
			if (identity === null || options.verify === undefined) {
				start();
				try {
					cleanup = setup(stream) ?? undefined;
				} catch (error) {
					stream.close();
					throw error;
				}
				// setup 期间流可能已经结束（客户端立即断开）。
				if (closed) cleanup?.();
				return;
			}
			options.verify(identity).then(
				(allowed) => {
					if (closed) return;
					if (!allowed) return stream.close();
					start();
					try {
						cleanup = setup(stream) ?? undefined;
					} catch (error) {
						stream.close();
						request.log.error(error, "事件流的 setup 出错");
						return;
					}
					if (closed) cleanup?.();
				},
				(error: unknown) => {
					request.log.error(error, "打开事件流时核对凭据和成员失败，关掉这条流");
					stream.close();
				},
			);
		},
	};
}

function formatMessage({ event, data, id }: SseMessage): string {
	const lines = [`event: ${event}`];
	if (id !== undefined) lines.push(`id: ${id}`);
	for (const line of JSON.stringify(data).split("\n")) lines.push(`data: ${line}`);
	return `${lines.join("\n")}\n\n`;
}
