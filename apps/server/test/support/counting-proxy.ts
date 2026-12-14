import { createConnection, createServer, type Server } from "node:net";

/** 数据库前面的 TCP 转发，数一数数据库发给客户端的字节数（看「大的内容有没有从数据库读出来」）。 */
export async function countingProxy(databaseUrl: string) {
	const target = new URL(databaseUrl);
	let received = 0;
	const server: Server = createServer((client) => {
		const upstream = createConnection({ host: target.hostname, port: Number(target.port) });
		client.on("data", (chunk) => upstream.write(chunk));
		upstream.on("data", (chunk: Buffer) => {
			received += chunk.length;
			client.write(chunk);
		});
		client.on("close", () => upstream.destroy()).on("error", () => upstream.destroy());
		upstream.on("close", () => client.destroy()).on("error", () => client.destroy());
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	const url = new URL(databaseUrl);
	url.hostname = "127.0.0.1";
	url.port = String(port);
	return {
		url: url.toString(),
		received: () => received,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
