import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { onTestFinished } from "vitest";

/**
 * 一个连上去一定被拒绝的本机端口，`release` 之前一直如此（#832）。端口由一条本机连接的本端占着：绑定了、没有监听，连它的得到拒绝；
 * 系统分端口（别的测试 `listen(0)`、发起连接）时跳过它，所以不会有人在中途监听到它上面。先监听再关掉的话，空出来的端口
 * 随时可能被别的测试拿去监听，用例连到别人那里，可能假通过。本端显式绑在 127.0.0.1：别的连接也不会拿它当自己的端口（连到自己）。
 */
export async function holdClosedPort(): Promise<{ port: number; release(): Promise<void> }> {
	const accepted: Socket[] = [];
	const server = createServer((socket) => accepted.push(socket));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as { port: number };
	const holder = connect({ port, host: "127.0.0.1", localAddress: "127.0.0.1" });
	await once(holder, "connect");
	return {
		port: holder.localPort as number,
		release: async () => {
			holder.destroy();
			for (const socket of accepted) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

/** {@link holdClosedPort}，到这条用例结束为止。 */
export async function closedPort(): Promise<number> {
	const { port, release } = await holdClosedPort();
	onTestFinished(release);
	return port;
}

/**
 * 测试控制面第一次启动时的端口从系统临时端口范围之外取（#1236）。
 *
 * 控制面重启要重新绑到原来的端口：旧实例关掉到 `holdPorts` 占住之间有一小段空档。端口如果是向系统要的临时端口（`listen(0)`），
 * 这期间同一台机器上别的测试的 `listen(0)` 或出站连接会把它分走，新实例再监听就得到 EADDRINUSE。这里的范围在 Linux 的
 * 32768–60999 和 macOS 的 49152–65535 之下，系统不会按临时端口分出去，别的测试也要显式指定这个端口才碰得到。
 */
const FIRST = 20000;
const LAST = 30999;

/**
 * 系统给 `listen(0)` 和出站连接分端口时用的范围的下限（Linux 的 ip_local_port_range、macOS 的 ip.portrange）。
 * {@link freePortPair} 的端口都在它之下，测试用它证明这一点。
 */
export function ephemeralFirstPort(): number {
	if (process.platform === "linux") {
		const [first] = readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8")
			.trim()
			.split(/\s+/);
		return Number(first);
	}
	if (process.platform === "darwin") {
		const text = execFileSync("sysctl", ["-n", "net.inet.ip.portrange.first"], {
			encoding: "utf8",
		});
		return Number(text.trim());
	}
	// 别的平台不跑这些测试；这个下限也低于 Windows 的临时端口范围（49152 起）。
	return 32768;
}

/** 现在能不能监听这个端口（试完就关掉，留给真正要监听的实例）。 */
async function bindable(port: number): Promise<boolean> {
	const server = createServer();
	try {
		server.listen(port, "127.0.0.1");
		await once(server, "listening");
		return true;
	} catch {
		return false;
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

/**
 * 取 `count` 个互不相同、现在空着的端口：一个用例要几个端口的时候就取一次，不要连着几次 {@link freePortPair} 那样的做法，
 * 系统可能把刚放掉的同一个端口再分给下一次。这里只试一次；试端口和真正监听之间如果被别的测试进程同时挑中、抢先监听
 * 了，调用方换一组重试。
 */
export function freePorts(count: 2): Promise<[number, number]>;
export function freePorts(count: number): Promise<number[]>;
export async function freePorts(count: number): Promise<number[]> {
	const ports = new Set<number>();
	for (let attempt = 0; attempt < 400 * count && ports.size < count; attempt++) {
		const port = FIRST + Math.floor(Math.random() * (LAST - FIRST + 1));
		if (ports.has(port)) continue;
		if (await bindable(port)) ports.add(port);
	}
	if (ports.size < count) {
		throw new Error(`在 ${FIRST}–${LAST} 里找不到 ${count} 个空着的端口：占用测试端口的进程太多了`);
	}
	return [...ports];
}

/** {@link freePorts} 的两个：测试控制面的 HTTP 和 gRPC。 */
export async function freePortPair(): Promise<{ http: number; grpc: number }> {
	const [http, grpc] = await freePorts(2);
	return { http, grpc };
}
