// 打开事件流时的交错（#499，#935 第 1 轮）：访问检查在请求一开始，到流登记之间还有异步的读库；这段时间里的移出、吊销广播
// 找不到这条流。`registerSse` 的 `verify` 在登记之后、`setup`（订阅、补发历史）之前按库再核对一次。这里用真的 HTTP 连接和
// 由测试放行的核对，把时序定死：
// - 核对还没回来时来了广播（closeWhere）：流关掉，`setup` 不调用，客户端收不到业务事件；
// - 核对说不行、核对出错：同样关掉，不调用 `setup`；
// - 核对说行：调用 `setup`，业务事件照常到；
// - 响应头（客户端的「连上了」）在核对放行、`setup` 订阅之后才发，核对期间发布的事件不会在客户端以为连上之后丢掉（#832）。
import http from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { Access } from "../src/auth/access-guard.js";
import { systemClock } from "../src/clock.js";
import type { ProjectId } from "../src/projects/project-id.js";
import { registerSse, type Sse, type StreamIdentity } from "../src/sse/sse.js";

const clock = { ...systemClock, now: () => new Date("2026-01-01T00:00:00.000Z") };

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.reverse()) await fn();
	cleanup = [];
});

const access = {
	credential: "personal",
	userId: "bob",
	name: "bob",
	tokenName: "t",
	loginId: null,
	tokenId: "token-bob",
	adminActionId: null,
	project: "p" as ProjectId,
	role: "editor",
	scopes: ["read"],
} satisfies Access;

/** 一条 SSE 路由：请求带上面的身份；核对由测试放行（`decide`）。 */
async function start() {
	const asked: StreamIdentity[] = [];
	let decide!: (allowed: boolean | Error) => void;
	const verdict = new Promise<boolean>((resolve, reject) => {
		decide = (allowed) => (allowed instanceof Error ? reject(allowed) : resolve(allowed));
	});
	let setups = 0;
	let response: http.ServerResponse | undefined;
	const app = Fastify();
	const sse: Sse = registerSse(app, {
		clock,
		version: "test",
		verify: (identity) => {
			asked.push(identity);
			return verdict;
		},
	});
	app.addHook("onRequest", async (request) => {
		request.access = access;
	});
	app.get("/events", (request, reply) => {
		response = reply.raw;
		sse.open(request, reply, (stream) => {
			setups++;
			stream.send({ event: "business", data: { secret: "会话的内容" } });
			return undefined;
		});
	});
	await app.listen({ port: 0, host: "127.0.0.1" });
	cleanup.push(() => app.close());
	const { port } = app.server.address() as AddressInfo;
	const body = new Promise<string>((resolve, reject) => {
		const req = http.get({ host: "127.0.0.1", port, path: "/events" }, (res) => {
			let text = "";
			res.setEncoding("utf8");
			res.on("data", (chunk: string) => {
				text += chunk;
			});
			res.on("end", () => resolve(text));
		});
		req.on("error", reject);
		cleanup.push(() => {
			req.destroy();
		});
	});
	// 等流登记好（`identities` 里有它），核对还没放行。
	while (sse.identities().length === 0) await new Promise((r) => setTimeout(r, 5));
	return {
		sse,
		asked,
		decide,
		body,
		setups: () => setups,
		headersSent: () => response?.headersSent ?? false,
	};
}

describe("打开事件流：登记之后、订阅之前再核对一次", () => {
	it("核对还没回来时来了移出的广播：流关掉，setup 不调用，收不到业务事件；核对随后说行也不再打开", async () => {
		const { sse, asked, decide, body, setups } = await start();
		expect(asked).toEqual([{ userId: "bob", loginId: null, tokenId: "token-bob", project: "p" }]);
		expect(sse.closeWhere((s) => s.userId === "bob" && s.project === "p")).toBe(1);
		decide(true);
		const text = await body;
		expect(text).not.toContain("business");
		expect(setups()).toBe(0);
		expect(sse.size).toBe(0);
	});

	it("核对说不行：关掉，不调用 setup", async () => {
		const { decide, body, setups } = await start();
		decide(false);
		expect(await body).not.toContain("business");
		expect(setups()).toBe(0);
	});

	it("核对出错（读库失败）：关掉，不调用 setup", async () => {
		const { decide, body, setups } = await start();
		decide(new Error("库连不上"));
		expect(await body).not.toContain("business");
		expect(setups()).toBe(0);
	});

	it("响应头在核对放行、setup 订阅之后才发：核对期间客户端还没「连上」，连上之后的事件都送得到", async () => {
		const { sse, decide, setups, headersSent } = await start();
		expect(headersSent(), "核对还没回来就发了响应头").toBe(false);
		decide(true);
		while (setups() === 0) await new Promise((r) => setTimeout(r, 5));
		expect(headersSent()).toBe(true);
		sse.closeWhere(() => true);
	});

	it("核对说不行：同样先发响应头再结束（和原来一样，客户端看到的是流结束）", async () => {
		const { decide, body, headersSent } = await start();
		decide(false);
		const text = await body;
		expect(headersSent()).toBe(true);
		expect(text).toContain("retry:");
	});

	it("核对说行：调用 setup，业务事件照常到", async () => {
		const { sse, decide, setups } = await start();
		decide(true);
		while (setups() === 0) await new Promise((r) => setTimeout(r, 5));
		expect(sse.size).toBe(1);
		sse.closeWhere(() => true);
	});
});
