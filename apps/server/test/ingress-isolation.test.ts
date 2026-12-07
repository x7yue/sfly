// 对外监听的入口收到处理不了的请求：只影响这一条请求，控制面照常运行，已经连上的 Agent 照常工作。
// 每个用例用真的控制面和真的网络连接，请求的字节由测试自己写。

import { connect as connectHttp2 } from "node:http2";
import { connect as connectNet, Server } from "node:net";
import { Writable } from "node:stream";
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
import { FakeAgent } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 测试期间进程里没有被捕获的异常和被拒绝的 promise（暂时拿掉别的监听者，测完放回去）。 */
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

const request = (target: string, headers: string[] = [], method = "GET", body = "") =>
	`${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n${headers.map((h) => `${h}\r\n`).join("")}Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;

describe("入口收到处理不了的请求：只影响这一条请求，控制面和已连上的 Agent 照常", () => {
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
		)("入口收到处理不了的请求（%s）：这一条请求被关掉，控制面和已连上的 Agent 照常", async (_name, headers) => {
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
		)("入口收到处理不了的请求（%s），带凭据和不带凭据各一次：控制面和已连上的 Agent 照常", async (name) => {
			const port = Number(new URL(cp.httpUrl).port);
			for (const credentials of [[], await auth()]) {
				const bytes = shapes(credentials).find(([n]) => n === name)?.[1] ?? "";
				await exchange(port, bytes);
			}
			expect(watch.escaped).toEqual([]);
			await expectRunning();
		});
	});
	describe("接受连接时出了系统错误", () => {
		const accept = () =>
			Object.assign(new Error("accept EMFILE"), { code: "EMFILE", errno: -24, syscall: "accept" });
		const entries: Array<[string, () => Server]> = [
			["第一个入口", () => serverOn(cp.grpcUrl)],
			["第二个入口", () => serverOn(cp.httpUrl)],
		];

		it.each(
			entries,
		)("%s：进程不退出，只记一行，控制面和已连上的 Agent 照常，新的 Agent 能连上", async (_name, server) => {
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
