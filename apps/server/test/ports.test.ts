import { once } from "node:events";
import { createServer, type Server } from "node:net";
import { describe, expect, it } from "vitest";
import { ephemeralFirstPort, freePortPair } from "./support/ports.js";

function closeServer(server: Server): Promise<void> {
	return new Promise((resolve) => server.close(() => resolve()));
}

// 测试控制面第一次启动时用这对端口（#1236）：端口在系统临时端口范围之外，控制面重启的空档里不会被别的测试的
// `listen(0)` 或出站连接分走，`restart()` 重新绑到原端口时不会得到 EADDRINUSE。
describe("freePortPair", () => {
	it("两个端口互不相同，都在系统临时端口范围之外", async () => {
		const { http, grpc } = await freePortPair();
		expect(http).not.toBe(grpc);
		const first = ephemeralFirstPort();
		for (const port of [http, grpc]) {
			expect(port).toBeGreaterThanOrEqual(20000);
			expect(port).toBeLessThan(first);
			expect(port).toBeLessThanOrEqual(30999);
		}
	});

	it("给出的端口马上能监听", async () => {
		const { http, grpc } = await freePortPair();
		const servers: Server[] = [];
		try {
			for (const port of [http, grpc]) {
				const server = createServer().listen(port, "127.0.0.1");
				await once(server, "listening");
				servers.push(server);
			}
		} finally {
			await Promise.all(servers.map(closeServer));
		}
	});
});
