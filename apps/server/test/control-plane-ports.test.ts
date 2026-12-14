// 测试控制面第一次启动用的端口在系统临时端口范围之外（#1236）。`restart()` 从关掉旧实例到 `holdPorts` 占住端口之间有一小段
// 空档：端口如果是临时端口，同一分片里并行的别的测试（`listen(0)`、发起连接）会把它分走，新实例重新监听就得到 EADDRINUSE。
// 这里钉住夹具的行为：启动和重启都用范围之外的端口，重启前后是同一对。
import { describe, expect, it } from "vitest";
import { ephemeralFirstPort } from "./support/ports.js";
import { startTestControlPlane } from "./support/test-control-plane.js";

const portOf = (url: string) => Number(new URL(url).port);

describe("测试控制面的端口", () => {
	it("在系统临时端口范围之外，重启前后不变", async () => {
		const cp = await startTestControlPlane();
		try {
			const http = portOf(cp.httpUrl);
			const grpc = portOf(cp.grpcUrl);
			expect(http).toBeLessThan(ephemeralFirstPort());
			expect(grpc).toBeLessThan(ephemeralFirstPort());
			await cp.restart();
			expect(portOf(cp.httpUrl)).toBe(http);
			expect(portOf(cp.grpcUrl)).toBe(grpc);
		} finally {
			await cp.close();
		}
	});
});
