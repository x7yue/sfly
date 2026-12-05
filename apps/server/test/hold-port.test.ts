import { once } from "node:events";
import { type AddressInfo, connect, createServer, type Server } from "node:net";
import { describe, expect, it } from "vitest";
import { holdPorts } from "./support/hold-port.js";

/** 取一个现在空着的端口（取完就关掉）。 */
async function freePort(): Promise<number> {
	const server = createServer().listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	await closeServer(server);
	return port;
}

async function connectCode(port: number): Promise<string> {
	const socket = connect({ host: "127.0.0.1", port });
	try {
		const [error] = (await Promise.race([
			once(socket, "error"),
			once(socket, "connect").then(() => [{ code: "connected" }]),
		])) as [{ code?: string }];
		return error.code ?? "error";
	} finally {
		socket.destroy();
	}
}

function closeServer(server: Server): Promise<void> {
	return new Promise((resolve) => server.close(() => resolve()));
}

async function listenOn(port: number): Promise<Server> {
	const server = createServer().listen(port, "127.0.0.1");
	await once(server, "listening");
	return server;
}

// 控制面重启时旧端口空着的那段时间，系统会把它当本端端口分给本机别的出站连接（#486）：占着的端口不能被分走，
// 但不能挡住新实例在同一个端口上监听，也不能让连它的人以为那里有服务。
describe("holdPorts", () => {
	it("占着的端口上没有服务：连它得到拒绝，和空着时一样", async () => {
		const port = await freePort();
		expect(await connectCode(port)).toBe("ECONNREFUSED");
		const held = await holdPorts([port]);
		try {
			expect(await connectCode(port)).toBe("ECONNREFUSED");
		} finally {
			await held.release();
		}
	});

	it("占着的时候同一个端口照样能监听，放开之后监听不受影响", async () => {
		const [first, second] = [await freePort(), await freePort()];
		const held = await holdPorts([first, second]);
		const servers: Server[] = [];
		try {
			servers.push(await listenOn(first), await listenOn(second));
			expect(await connectCode(first)).toBe("connected");
		} finally {
			await held.release();
			await Promise.all(servers.map(closeServer));
		}
		await closeServer(await listenOn(first));
	});

	it("占不上就拒绝，已经占上的放开，不留连接", async () => {
		const free = await freePort();
		const busy = await listenOn(await freePort());
		try {
			await expect(holdPorts([free, (busy.address() as AddressInfo).port])).rejects.toThrow();
			// 第一个端口没有被留着：能再占一次。
			await (await holdPorts([free])).release();
		} finally {
			await closeServer(busy);
		}
	});
});
