import { once } from "node:events";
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
