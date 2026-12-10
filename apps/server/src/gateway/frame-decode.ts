// 把收齐的一条消息解成 AgentMessage。
import { createMethodSerializationLookup } from "@connectrpc/connect/protocol";
import { AgentGateway, type AgentMessage } from "@sfly/proto";
import { GATEWAY_BINARY_OPTIONS } from "./connection-budget.js";

const NO_WRITE_LIMIT = 0xffffffff;

export type FrameDecoder = (bytes: Uint8Array) => AgentMessage;

/** 解码入站消息：和连接库对这个方法的入站消息用同一个解码入口、同样的选项，解码失败时抛同一种错误。 */
export function createFrameDecoder(readMaxBytes: number): FrameDecoder {
	const parse = createMethodSerializationLookup(
		AgentGateway.method.session,
		GATEWAY_BINARY_OPTIONS,
		undefined,
		{ readMaxBytes, writeMaxBytes: NO_WRITE_LIMIT },
	).getI(true).parse;
	return function decodeFrame(bytes) {
		return parse(bytes) as AgentMessage;
	};
}
