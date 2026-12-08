// 对外监听的入口收到处理不了的请求：完成握手之后的连接上只影响这一条请求，完成握手之前的连接被关掉；
// 控制面照常运行，已经连上的 Agent 照常工作。
// 每个用例用真的控制面和真的网络连接，请求的字节由测试自己写。

import { type ClientHttp2Session, connect as connectHttp2, Http2ServerResponse } from "node:http2";
import { connect as connectNet, Server } from "node:net";
import { Writable } from "node:stream";
import { create, toBinary } from "@bufbuild/protobuf";
import { AgentMessageSchema } from "@sfly/proto";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	type MockInstance,
	vi,
} from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { AGENT_MAX_CONCURRENT_STREAMS } from "../src/gateway/agent-gateway.js";
import { agentClock, credentialFor, FakeAgent } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 收集测试期间没有被处理的错误。 */
function watchEscapes() {
	const escaped: unknown[] = [];
	const exceptionListeners = process.listeners("uncaughtException");
	const rejectionListeners = process.listeners("unhandledRejection");
	process.removeAllListeners("uncaughtException");
	process.removeAllListeners("unhandledRejection");
	const collect = (error: unknown) => escaped.push(error);
	process.on("uncaughtException", collect);
	process.on("unhandledRejection", collect);
	return {
		escaped,
		restore() {
			process.off("uncaughtException", collect);
			process.off("unhandledRejection", collect);
			for (const listener of exceptionListeners) process.on("uncaughtException", listener);
			for (const listener of rejectionListeners) process.on("unhandledRejection", listener);
		},
	};
}

/** 写出 `bytes`，读到连接关闭或等够 `waitMs` 为止，返回收到的内容。 */
function exchange(port: number, bytes: Buffer | string, waitMs = 300): Promise<string> {
	return new Promise((resolve) => {
		const socket = connectNet(port, "127.0.0.1");
		let received = "";
		socket.on("data", (chunk) => {
			received += chunk.toString("latin1");
		});
		socket.on("error", () => resolve(received));
		socket.on("close", () => resolve(received));
		socket.write(bytes);
		setTimeout(() => {
			socket.destroy();
			resolve(received);
		}, waitMs);
	});
}

/** 一条 Agent 连接上的请求，用给定的头；返回这条请求是怎么结束的。 */
function agentRequest(url: string, headers: Record<string, string>): Promise<string> {
	return new Promise((resolve) => {
		const session = connectHttp2(new URL(url));
		session.on("error", () => resolve("连接出错"));
		session.on("close", () => resolve("连接关闭"));
		const timer = setTimeout(() => {
			session.destroy();
			resolve("超时");
		}, 2_000);
		const request = session.request({
			":method": "POST",
			":path": "/sfly.agent.v1.AgentGateway/Session",
			"content-type": "application/grpc",
			te: "trailers",
			...headers,
		});
		request.on("error", () => {});
		request.on("response", () => {});
		request.on("close", () => {
			clearTimeout(timer);
			session.destroy();
			resolve("请求结束");
		});
		request.end(Buffer.alloc(5));
	});
}

/** 一条流的结果。 */
interface StreamResult {
	ended: boolean;
	status?: number;
	grpcStatus?: string;
}

/** 在已经建立的连接上开一条流，用给定的头；返回它是怎么结束的、收到了什么。 */
function openStream(
	session: ClientHttp2Session,
	headers: Record<string, string>,
): Promise<StreamResult> {
	return new Promise((resolve) => {
		const result: StreamResult = { ended: false };
		const timer = setTimeout(() => resolve(result), 2_000);
		const stream = session.request({
			":method": "POST",
			":path": "/sfly.agent.v1.AgentGateway/Session",
			"content-type": "application/grpc",
			te: "trailers",
			...headers,
		});
		const grpcStatus = (received: Record<string, unknown>) => {
			const value = received["grpc-status"];
			if (typeof value === "string") result.grpcStatus = value;
		};
		stream.on("error", () => {});
		stream.on("response", (received) => {
			result.status = Number(received[":status"]);
			grpcStatus(received);
		});
		stream.on("trailers", grpcStatus);
		stream.on("close", () => {
			clearTimeout(timer);
			result.ended = true;
			resolve(result);
		});
		stream.end(Buffer.alloc(5));
	});
}

/**
 * 让下一个响应在写出时失败一次（控制面自己的处理失败，和请求的内容无关）。返回的对象用来还原。
 * `error` 是抛出的值；`before` 在抛出之前调用（用来把这条流先从连接上拿掉）。
 */
function failNextResponse(
	error: unknown = new Error("controlled failure"),
	before?: (res: Http2ServerResponse) => void,
) {
	return vi.spyOn(Http2ServerResponse.prototype, "writeHead").mockImplementationOnce(function (
		this: Http2ServerResponse,
	) {
		before?.(this);
		throw error;
	});
}

/** 一条 Agent 连接的请求头。 */
const SESSION_HEADERS = {
	":method": "POST",
	":path": "/sfly.agent.v1.AgentGateway/Session",
	"content-type": "application/grpc",
	te: "trailers",
};

/**
 * 在这条连接上完成握手，返回握手的那条请求和是否完成；完成时服务端已放开同时处理的请求数，客户端也已确认，
 * 之后在这条连接上可以同时发几条请求。
 */
async function handshakeOn(session: ClientHttp2Session, url: string, name: string, now: Date) {
	const token = await credentialFor(url, name);
	const done = new Promise<boolean>((resolve) => {
		const timer = setTimeout(() => resolve(false), 2_000);
		session.on("remoteSettings", (settings) => {
			if (settings.maxConcurrentStreams !== AGENT_MAX_CONCURRENT_STREAMS) return;
			clearTimeout(timer);
			resolve(true);
		});
	});
	const hello = session.request(SESSION_HEADERS);
	hello.on("error", () => {});
	// 读走服务端的回复：不读的话这条连接关不掉。
	hello.resume();
	const body = toBinary(
		AgentMessageSchema,
		create(AgentMessageSchema, {
			body: {
				case: "hello",
				value: {
					name,
					slots: 1,
					token,
					agentVersion: packageJson.version,
					...agentClock(now, 1_000),
				},
			},
		}),
	);
	const bytes = Buffer.alloc(5 + body.length);
	bytes.writeUInt32BE(body.length, 1);
	Buffer.from(body).copy(bytes, 5);
	hello.write(bytes);
	return { hello, completed: await done };
}

/**
 * 同一条连接上：先完成握手，再是一条被拒绝的流和正常的流；返回各自的结果和连接是否还开着。
 * `failOnce` 时被拒绝的那一条是控制面自己的处理失败，不是请求的内容。
 */
async function sameConnection(
	url: string,
	name: string,
	now: Date,
	rejectedHeaders: Record<string, string>,
	failOnce = false,
) {
	const session = connectHttp2(new URL(url));
	session.on("error", () => {});
	try {
		const { hello, completed } = await handshakeOn(session, url, name, now);
		let rejected: StreamResult;
		let normal: StreamResult;
		if (failOnce) {
			const spy = failNextResponse();
			try {
				rejected = await openStream(session, rejectedHeaders);
			} finally {
				spy.mockRestore();
			}
			normal = await openStream(session, {});
		} else {
			[rejected, normal] = await Promise.all([
				openStream(session, rejectedHeaders),
				openStream(session, {}),
			]);
		}
		const later = await openStream(session, {});
		return {
			completed,
			rejected,
			normal,
			later,
			open: !session.closed && !session.destroyed,
			agent: !hello.closed,
		};
	} finally {
		session.destroy();
	}
}

/**
 * 还没完成握手的连接上：一条被拒绝的流；返回它的结果、这条连接是否被关掉，以及之后新开的连接能否完成握手。
 * `failOnce` 时被拒绝的那一条是控制面自己的处理失败，不是请求的内容。
 */
async function beforeHandshake(
	url: string,
	name: string,
	now: Date,
	rejectedHeaders: Record<string, string>,
	failOnce = false,
) {
	const session = connectHttp2(new URL(url));
	session.on("error", () => {});
	let fresh: ClientHttp2Session | undefined;
	try {
		const closed = new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => resolve(false), 1_000);
			session.once("close", () => {
				clearTimeout(timer);
				resolve(true);
			});
		});
		const spy = failOnce ? failNextResponse() : undefined;
		let rejected: StreamResult;
		try {
			rejected = await openStream(session, rejectedHeaders);
		} finally {
			spy?.mockRestore();
		}
		const wasClosed = await closed;
		fresh = connectHttp2(new URL(url));
		fresh.on("error", () => {});
		const { hello, completed } = await handshakeOn(fresh, url, name, now);
		return { rejected, closed: wasClosed, completed, agent: !hello.closed };
	} finally {
		session.destroy();
		fresh?.destroy();
	}
}

const request = (target: string, headers: string[] = [], method = "GET", body = "") =>
	`${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n${headers.map((h) => `${h}\r\n`).join("")}Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;

describe("入口收到处理不了的请求：控制面和已连上的 Agent 照常", () => {
	let cp: TestControlPlane;
	let clock: ManualClock;
	let errors: MockInstance<typeof console.error>;
	let agent: FakeAgent;
	let watch: ReturnType<typeof watchEscapes>;
	const quiet = new Writable({ write: (_chunk, _encoding, done) => done() });
	const logged = () => errors.mock.calls.map((call) => call.map(String).join(" ")).join("\n");

	/** 控制面启动时开始监听的服务器对象。 */
	const servers: Server[] = [];
	const serverOn = (url: string): Server => {
		const port = Number(new URL(url).port);
		const found = servers.find(
			(server) => (server.address() as { port: number } | null)?.port === port,
		);
		if (found === undefined) throw new Error(`没有在端口 ${port} 上监听的服务器`);
		return found;
	};

	beforeAll(async () => {
		clock = new ManualClock();
		const listen = Server.prototype.listen;
		const spy = vi.spyOn(Server.prototype, "listen").mockImplementation(function (
			this: Server,
			...args: unknown[]
		) {
			servers.push(this);
			return (listen as (...a: unknown[]) => Server).apply(this, args);
		});
		try {
			cp = await startTestControlPlane({ clock, logger: { stream: quiet } });
		} finally {
			spy.mockRestore();
		}
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-ingress", slots: 1 });
	});
	afterAll(async () => {
		await agent.disconnect();
		await cp.close();
	});
	beforeEach(() => {
		errors = vi.spyOn(console, "error").mockImplementation(() => {});
		watch = watchEscapes();
	});
	afterEach(() => {
		watch.restore();
		errors.mockRestore();
	});

	/** 控制面还在：HTTP 接口照常回答，已经连着的 Agent 照常收发，新的 Agent 也能连上。 */
	async function expectRunning(): Promise<void> {
		expect((await cp.fetch("/api/projects")).status).toBe(200);
		await agent.heartbeat();
		expect(agent.ended).toBe(false);
		const another = await FakeAgent.connect(cp.grpcUrl, { name: "agent-ingress-new", slots: 1 });
		await another.disconnect();
	}

	describe("第一个入口", () => {
		const shapes: Array<[string, Record<string, string>]> = [
			["地址写法 1", { ":authority": "::1:80" }],
			["地址写法 2", { ":authority": "h:99999" }],
			["地址写法 3", { ":authority": "[::1" }],
			["地址写法 4", { ":authority": "h:-1" }],
			["地址写法 5", { ":authority": "1:2:3:4" }],
			["地址写法 6", { ":authority": "h:65536" }],
			["地址写法 7", { ":authority": "%" }],
			["地址写法 8", { ":authority": "a b" }],
			["地址写法 9", { ":authority": "" }],
			["地址写法 10", { ":authority": "u@h@x" }],
			["地址写法 11", { ":authority": "http://h" }],
		];
		it.each(
			shapes,
		)("入口收到处理不了的请求：只关掉这一条请求，控制面和已连上的 Agent 照常", async (_name, headers) => {
			const outcome = await agentRequest(cp.grpcUrl, headers);
			expect(watch.escaped).toEqual([]);
			expect(outcome).not.toBe("超时");
			await expectRunning();
			expect(watch.escaped).toEqual([]);
		});

		it("连续发来很多条处理不了的请求：日志里这个时间窗口只写一行", async () => {
			clock.advance(60_000);
			for (let i = 0; i < 20; i++) await agentRequest(cp.grpcUrl, { ":authority": "::1:80" });
			expect(
				logged()
					.split("\n")
					.filter((l) => l.includes("处理不了")),
			).toHaveLength(1);
		});
	});

	describe("同一条连接上", () => {
		it("完成握手之后的连接上，一条请求被拒绝：同一条连接上的别的请求照常收发", async () => {
			const out = await sameConnection(cp.grpcUrl, "agent-same-1", clock.now(), {
				":authority": "::1:80",
			});
			expect(out.completed).toBe(true);
			expect(out.rejected.ended).toBe(true);
			expect(out.rejected.status).toBeUndefined();
			expect(out.normal.status).toBe(200);
			expect(out.normal.grpcStatus).toBeDefined();
			expect(out.later.status).toBe(200);
			expect(out.open).toBe(true);
			expect(out.agent).toBe(true);
			await expectRunning();
		});

		it("完成握手之后的连接上，一条请求的处理失败：同一条连接上的别的请求照常收发", async () => {
			const out = await sameConnection(cp.grpcUrl, "agent-same-2", clock.now(), {}, true);
			expect(out.completed).toBe(true);
			expect(out.rejected.ended).toBe(true);
			expect(out.rejected.status).toBeUndefined();
			expect(out.normal.status).toBe(200);
			expect(out.normal.grpcStatus).toBeDefined();
			expect(out.later.status).toBe(200);
			expect(out.open).toBe(true);
			expect(out.agent).toBe(true);
			await expectRunning();
		});

		it("完成握手之前的连接上，一条请求被拒绝：这条连接被关掉，之后新开的连接照常完成握手", async () => {
			const out = await beforeHandshake(cp.grpcUrl, "agent-fresh-1", clock.now(), {
				":authority": "::1:80",
			});
			expect(out.rejected.ended).toBe(true);
			expect(out.rejected.status).toBeUndefined();
			expect(out.closed).toBe(true);
			expect(out.completed).toBe(true);
			expect(out.agent).toBe(true);
			expect(watch.escaped).toEqual([]);
			await expectRunning();
		});

		it("完成握手之前的连接上，一条请求的处理失败：这条连接被关掉，之后新开的连接照常完成握手", async () => {
			const out = await beforeHandshake(cp.grpcUrl, "agent-fresh-2", clock.now(), {}, true);
			expect(out.rejected.ended).toBe(true);
			expect(out.rejected.status).toBeUndefined();
			expect(out.closed).toBe(true);
			expect(out.completed).toBe(true);
			expect(out.agent).toBe(true);
			expect(watch.escaped).toEqual([]);
			await expectRunning();
		});

		it("一条请求的处理失败：这一条请求结束，日志里这个时间窗口只写一行，控制面和已连上的 Agent 照常", async () => {
			clock.advance(60_000);
			for (let i = 0; i < 20; i++) {
				const spy = failNextResponse();
				try {
					expect(await agentRequest(cp.grpcUrl, {})).toBe("请求结束");
				} finally {
					spy.mockRestore();
				}
			}
			const text = logged();
			expect(text.split("\n").filter((l) => l.includes("处理不了"))).toHaveLength(1);
			expect(text).not.toContain("controlled failure");
			expect(text).not.toContain("handler for rpc");
			expect(watch.escaped).toEqual([]);
			await expectRunning();
		});
	});

	describe("请求失败的日志：只有来源地址和错误码", () => {
		/** 在新开的连接上发一条请求；返回控制面看到的来源地址（本机这一端的地址）和这条流的结果。 */
		const requestFrom = async (headers: Record<string, string>) => {
			const session = connectHttp2(new URL(cp.grpcUrl));
			session.on("error", () => {});
			try {
				await new Promise<void>((resolve) => session.once("connect", () => resolve()));
				const source = (session.socket.localAddress ?? "").replace(/^::ffff:/i, "");
				return { source, result: await openStream(session, headers) };
			} finally {
				session.destroy();
			}
		};
		const lines = () =>
			logged()
				.split("\n")
				.filter((l) => l.includes("处理不了"));

		it.each([
			["系统错误码", Object.assign(new Error("secret-text"), { code: "EPIPE" }), "EPIPE"],
			[
				"不合规的错误码",
				Object.assign(new Error("secret-text"), { code: "bad code: token=secret-text" }),
				"未知",
			],
			["不是字符串的错误码", Object.assign(new Error("secret-text"), { code: 13 }), "未知"],
			["没有错误码", new Error("secret-text"), "未知"],
			["抛出的不是错误对象", "secret-text", "未知"],
			[
				"包了一层的系统错误码",
				Object.assign(new Error("secret-text"), {
					code: 13,
					cause: Object.assign(new Error("secret-text"), { code: "EMFILE" }),
				}),
				"EMFILE",
			],
			[
				"包了两层、外层的错误码不合规",
				Object.assign(new Error("secret-text"), {
					code: "bad code: token=secret-text",
					cause: Object.assign(new Error("secret-text"), {
						code: 13,
						cause: Object.assign(new Error("secret-text"), { code: "ECONNABORTED" }),
					}),
				}),
				"ECONNABORTED",
			],
			[
				"cause 指回自己",
				(() => {
					const looped: Error & { cause?: unknown } = new Error("secret-text");
					looped.cause = looped;
					return looped;
				})(),
				"未知",
			],
		])("请求失败时，日志保留来源地址和错误类别", async (_name, thrown, code) => {
			clock.advance(60_000);
			const seen: Array<string | undefined> = [];
			const spy = failNextResponse(thrown, (res) => {
				res.stream.destroy();
				seen.push(res.req.socket.remoteAddress);
			});
			let out: Awaited<ReturnType<typeof requestFrom>>;
			try {
				out = await requestFrom({});
			} finally {
				spy.mockRestore();
			}
			// 失败的时候连接上已经读不到来源地址。
			expect(seen).toEqual([undefined]);
			expect(out.source).not.toBe("");
			expect(lines()).toHaveLength(1);
			expect(lines()[0]).toContain(`来源地址 ${out.source} 的一条请求处理不了（${code}）`);
			const text = logged();
			expect(text).not.toContain("secret-text");
			expect(text).not.toContain("controlled failure");
			expect(text).not.toContain("ingress-isolation");
			expect(watch.escaped).toEqual([]);
		});

		it("请求在开始处理时就失败（同步的那一支）：来源地址和错误码一样，没有错误的内容", async () => {
			clock.advance(60_000);
			const out = await requestFrom({ ":authority": "::1:80" });
			expect(out.result.ended).toBe(true);
			expect(out.source).not.toBe("");
			expect(lines()).toHaveLength(1);
			expect(lines()[0]).toContain(`来源地址 ${out.source} 的一条请求处理不了（ERR_INVALID_URL）`);
			const text = logged();
			expect(text).not.toContain("Invalid URL");
			expect(text).not.toContain("::1:80");
			expect(watch.escaped).toEqual([]);
		});
	});

	describe("第二个入口", () => {
		const auth = async () => {
			const headers = await cp.users.sign({});
			const lines: string[] = [];
			for (const [key, value] of headers) lines.push(`${key}: ${value}`);
			return lines;
		};
		const shapes = (credentials: string[]): Array<[string, string]> => [
			["路径 1", request("/api/%zz", credentials)],
			["路径 2", request("/api/runs/%E0%A4%A", credentials)],
			["路径 3", request("http://[::1/api/projects", credentials)],
			["路径 4", request("http://x:99999/api/projects", credentials)],
			["路径 5", request("/api/\u0000x", credentials)],
			["路径 6", request("*", credentials)],
			["路径 7", request("/api/projects?a=%zz&b[]=1&b[c]=2&limit=%zz", credentials)],
			["路径 8", request(`/api/${"a".repeat(70_000)}`, credentials)],
			["头 1", request("/api/projects", [...credentials, "X-Forwarded-For: [[[,,, :::"])],
			[
				"头 2",
				request("/api/projects", [
					...credentials,
					"X-Forwarded-Host: [::1",
					"X-Forwarded-Proto: ???",
				]),
			],
			["头 3", request("/api/projects", [...credentials, 'Forwarded: for=;;=;by=""'])],
			["头 4", request("/api/projects", [...credentials, "Origin: http://[::1"])],
			[
				"头 5",
				request(
					"/api/projects",
					[...credentials, "Origin: ::::", "Access-Control-Request-Method: POST"],
					"OPTIONS",
				),
			],
			["头 6", request("/api/projects", [...credentials, "Cookie: %zz=%zz; ===; ;;;"])],
			[
				"头 7",
				request(
					"/api/projects",
					[...credentials, "Content-Type: application/json; charset=bogus"],
					"POST",
					"{}",
				),
			],
			[
				"头 8",
				request(
					"/api/projects",
					[...credentials, "Content-Type: multipart/form-data; boundary="],
					"POST",
					"x",
				),
			],
			[
				"头 9",
				request(
					"/api/projects",
					[...credentials, "Content-Encoding: gzip", "Content-Type: application/json"],
					"POST",
					"notgzip",
				),
			],
			["头 10", request("/api/projects", [...credentials, "Range: bytes=zz-"])],
			["头 11", request("/api/projects", [...credentials, `X-A: ${"a".repeat(100_000)}`])],
			[
				"头 12",
				request("/api/events", [...credentials, "Last-Event-ID: éé", "Accept: text/event-stream"]),
			],
			[
				"头 13",
				`GET /api/projects HTTP/1.1\r\nHost: ::1:80\r\n${credentials.join("\r\n")}\r\nConnection: close\r\n\r\n`,
			],
			[
				"头 14",
				`GET /api/projects HTTP/1.1\r\nHost: h:99999\r\n${credentials.join("\r\n")}\r\nConnection: close\r\n\r\n`,
			],
			[
				"体 1",
				request("/api/projects", [...credentials, "Content-Type: application/json"], "POST", "{{{"),
			],
			[
				"体 2",
				`POST /api/projects HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nContent-Type: application/json\r\n\r\nZZ\r\n`,
			],
			[
				"体 3",
				`POST /api/projects HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\n\r\n0\r\n\r\n`,
			],
			["连接 1", `BREW /api/projects HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`],
			["连接 2", "GET /api/projects\r\n\r\n"],
			["连接 3", Buffer.from([0, 1, 2, 255, 254, 13, 10, 13, 10]).toString("latin1")],
			["连接 4", "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"],
		];
		const names = shapes([]).map(([name]) => name);
		it.each(
			names,
		)("入口收到处理不了的请求，带凭据和不带凭据各一次：控制面和已连上的 Agent 照常", async (name) => {
			const port = Number(new URL(cp.httpUrl).port);
			for (const credentials of [[], await auth()]) {
				const bytes = shapes(credentials).find(([n]) => n === name)?.[1] ?? "";
				await exchange(port, bytes);
			}
			expect(watch.escaped).toEqual([]);
			await expectRunning();
		});
	});
	describe("服务器对象上出了错", () => {
		const accept = () =>
			Object.assign(new Error("accept EMFILE"), { code: "EMFILE", errno: -24, syscall: "accept" });
		const entries: Array<[string, () => Server]> = [
			["第一个入口", () => serverOn(cp.grpcUrl)],
			["第二个入口", () => serverOn(cp.httpUrl)],
		];

		it.each(
			entries,
		)("%s：只记一行，控制面和已连上的 Agent 照常，新的 Agent 能连上", async (_name, server) => {
			clock.advance(60_000);
			expect(() => server().emit("error", accept())).not.toThrow();
			expect(watch.escaped).toEqual([]);
			expect(
				logged()
					.split("\n")
					.filter((l) => l.includes("接受连接时出错")),
			).toHaveLength(1);
			expect(logged()).toContain("EMFILE");
			await expectRunning();
		});

		it("连续出很多次：日志里这个时间窗口只写一行", async () => {
			clock.advance(60_000);
			for (let i = 0; i < 20; i++) serverOn(cp.grpcUrl).emit("error", accept());
			for (let i = 0; i < 20; i++) serverOn(cp.httpUrl).emit("error", accept());
			expect(
				logged()
					.split("\n")
					.filter((l) => l.includes("接受连接时出错")),
			).toHaveLength(1);
		});
	});
});
