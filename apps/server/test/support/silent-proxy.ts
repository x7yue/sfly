import { createConnection, createServer, type Socket } from "node:net";

export interface SilentProxy {
	url: string;
	/**
	 * 让现有的连接静默中断：此后客户端发来的字节都被收下、丢掉，两个方向都不关、不报错；
	 * 之后新建的连接照常转发。
	 */
	goSilent(): void;
	/** 现有的连接上服务端发来的字节也被收下、丢掉（客户端收不到任何东西），连接不关。 */
	dropToClient(): void;
	/** 把现有的连接都断掉（两端都收到关闭）；之后新建的连接照常转发。 */
	cut(): void;
	close(): Promise<void>;
}

/** 在 TCP 层转发到 target 的代理，能让已经建立的连接静默中断（让连接静默中断的代理）。 */
export async function startSilentProxy(target: string): Promise<SilentProxy> {
	const { hostname, port } = new URL(target);
	const sockets = new Set<Socket>();
	const silentFlags = new Set<{ silent: boolean; dropToClient: boolean }>();
	const pairs = new Set<[Socket, Socket]>();

	const server = createServer((client) => {
		const upstream = createConnection({ host: hostname, port: Number(port) });
		const flag = { silent: false, dropToClient: false };
		const pair: [Socket, Socket] = [client, upstream];
		pairs.add(pair);
		silentFlags.add(flag);
		sockets.add(client).add(upstream);
		const release = () => {
			client.destroy();
			upstream.destroy();
			sockets.delete(client);
			sockets.delete(upstream);
			silentFlags.delete(flag);
			pairs.delete(pair);
		};
		client.on("data", (chunk: Buffer) => {
			if (!flag.silent) upstream.write(chunk);
		});
		upstream.on("data", (chunk: Buffer) => {
			if (!flag.dropToClient) client.write(chunk);
		});
		client.on("close", release).on("error", release);
		upstream.on("close", release).on("error", release);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (typeof address !== "object" || address === null) throw new Error("proxy has no address");
	return {
		url: `http://127.0.0.1:${address.port}`,
		goSilent() {
			for (const flag of silentFlags) flag.silent = true;
		},
		dropToClient() {
			for (const flag of silentFlags) flag.dropToClient = true;
		},
		cut() {
			for (const [client, upstream] of pairs) {
				client.destroy();
				upstream.destroy();
			}
		},
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	};
}
