// 参照路径：同样的路由选项、同样的会话循环形状，但请求流由连接库直接读，没有守卫。
// 用来给「入站字节 → 可见结局」的差分用例当期望值（旧路径的等价物，不是生产代码里保留的旁路）。
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { create } from "@bufbuild/protobuf";
import {
	Code,
	ConnectError,
	createConnectRouter,
	createContextValues,
	type HandlerContext,
	type ServiceImpl,
} from "@connectrpc/connect";
import {
	universalRequestFromNodeRequest,
	universalResponseToNodeResponse,
} from "@connectrpc/connect-node";
import {
	AgentGateway,
	type AgentMessage,
	type ServerMessage,
	ServerMessageSchema,
} from "@sfly/proto";
import { GATEWAY_BINARY_OPTIONS } from "../../src/gateway/connection-budget.js";

export interface ReferenceGateway {
	url: string;
	/** 握手之后收到的每条消息（`body.case`，没有 body 的记为 `empty`）。 */
	received: string[];
	/** 会话循环里记下的错误（不含「消息超过上限」，那一种在流的结局里）。 */
	errors: Array<{ code: number; message: string }>;
	close(): Promise<void>;
}

export async function startReferenceGateway(readMaxBytes: number): Promise<ReferenceGateway> {
	const received: string[] = [];
	const errors: Array<{ code: number; message: string }> = [];
	const service: ServiceImpl<typeof AgentGateway> = {
		async *session(
			requests: AsyncIterable<AgentMessage>,
			context: HandlerContext,
		): AsyncIterable<ServerMessage> {
			const inbound = requests[Symbol.asyncIterator]();
			await inbound.next();
			yield create(ServerMessageSchema, { body: { case: "welcome", value: {} } });
			let tooLarge: ConnectError | undefined;
			try {
				for (;;) {
					const next = await inbound.next();
					if (next.done) break;
					received.push(next.value.body.case ?? "empty");
				}
			} catch (error) {
				const found = ConnectError.from(error);
				if (
					found.code === Code.ResourceExhausted &&
					/^message size \d+ is larger than configured readMaxBytes \d+/.test(found.rawMessage)
				) {
					tooLarge = found;
				} else if (!context.signal.aborted) {
					// 对端取消时网关的连接已经关了，错误不再记。
					errors.push({ code: found.code, message: found.rawMessage });
				}
			}
			if (tooLarge) throw tooLarge;
		},
	};
	const router = createConnectRouter({
		readMaxBytes,
		binaryOptions: GATEWAY_BINARY_OPTIONS,
		acceptCompression: [],
	});
	router.service(AgentGateway, service);
	const route = router.handlers[0];
	if (route === undefined) throw new Error("没有路由");
	const server = http2.createServer((req, res) => {
		route(universalRequestFromNodeRequest(req, res, undefined, createContextValues()))
			.then((reply) => universalResponseToNodeResponse(reply, res))
			.catch(() => {
				if (!req.stream.closed) req.stream.close(http2.constants.NGHTTP2_PROTOCOL_ERROR);
			});
	});
	const sessions = new Set<http2.ServerHttp2Session>();
	server.on("session", (session) => {
		sessions.add(session);
		session.once("close", () => sessions.delete(session));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		received,
		errors,
		close: () =>
			new Promise<void>((resolve) => {
				for (const session of sessions) session.destroy();
				server.close(() => resolve());
			}),
	};
}
