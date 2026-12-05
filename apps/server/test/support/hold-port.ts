import { once } from "node:events";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";

/** 占住 127.0.0.1 上这几个端口到 `release()`（#486）：每个端口由一条显式绑定的本机连接占着，不监听，新实例照样能在同一个端口上监听。 */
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
