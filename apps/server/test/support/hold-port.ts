import { once } from "node:events";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";

/**
 * 占住 127.0.0.1 上这几个端口，到 `release()` 为止（#486）：控制面重启时旧实例关掉、新实例要在同一个端口上再监听，中间隔着迁移和启动
 * （升级测试里要几秒），端口空着的这段时间，系统会把它当本端端口分给本机别的出站连接，新实例就监听不上（EADDRINUSE）。
 * 每个端口由一条本机连接的本端占着：显式绑定、没有监听，系统分端口（发起连接、`listen(0)`）时跳过它，连它的得到拒绝（和空着时一样）；
 * 占着的是已连接的 socket，同一个地址上的 `listen` 照样成功，所以不用在新实例监听之前放开，监听之后再 `release()`。
 */
export async function holdPorts(ports: number[]): Promise<{ release(): Promise<void> }> {
	const peers: Socket[] = [];
	const holders: Socket[] = [];
	const peer = createServer((socket) => {
		peers.push(socket);
		socket.on("error", () => {});
	});
	const release = async () => {
		for (const socket of [...holders, ...peers]) socket.destroy();
		await new Promise<void>((resolve) => peer.close(() => resolve()));
	};
	try {
		peer.listen(0, "127.0.0.1");
		await once(peer, "listening");
		const peerPort = (peer.address() as AddressInfo).port;
		for (const port of ports) {
			const holder = connect({
				host: "127.0.0.1",
				port: peerPort,
				localAddress: "127.0.0.1",
				localPort: port,
			});
			holders.push(holder);
			await once(holder, "connect");
			holder.on("error", () => {});
		}
	} catch (error) {
		await release();
		throw error;
	}
	return { release };
}
