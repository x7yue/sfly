// 差分驱动：向一个网关（真实的或参照路径）开一条会话流，握手之后按步骤写字节，收集流的可见结局。
import { connect as connectHttp2, constants as http2Constants } from "node:http2";

export type Step =
	| { write: Buffer }
	| { end: true }
	| { cancel: true }
	| { wait: number }
	| { until: () => boolean };

export interface Outcome {
	/** 流在等待时间内关闭了。 */
	closed: boolean;
	status: string | undefined;
	message: string | undefined;
	/** 对端复位码（流以复位结束时）。 */
	rst: number | undefined;
	/** 握手之后处理器收到的消息。 */
	handled: string[];
	/** 会话循环里记下的错误。 */
	errors: Array<{ code: number; message: string }>;
}

export interface DriveTarget {
	port: number;
	handled(): string[];
	errors(): Array<{ code: number; message: string }>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 同一个目标上的一条连接，上面按顺序开多条流。 */
export function connectTarget(target: DriveTarget) {
	const session = connectHttp2(`http://127.0.0.1:${target.port}`);
	session.on("error", () => {});
	let counter = 0;
	return {
		async drive(
			hello: (name: string) => Buffer,
			steps: Step[],
			options: { closeWaitMs?: number; untilWaitMs?: number } = {},
		): Promise<Outcome> {
			const untilWaitMs = options.untilWaitMs ?? 3000;
			const handledBefore = target.handled().length;
			const errorsBefore = target.errors().length;
			const stream = session.request({
				":method": "POST",
				":authority": "localhost",
				":path": "/sfly.agent.v1.AgentGateway/Session",
				"content-type": "application/grpc",
				te: "trailers",
			});
			stream.on("error", () => {});
			let welcomed = false;
			let status: string | undefined;
			let message: string | undefined;
			const note = (headers: Record<string, unknown>) => {
				if (headers["grpc-status"] !== undefined) {
					status = String(headers["grpc-status"]);
					message = decodeURIComponent(String(headers["grpc-message"] ?? ""));
				}
			};
			stream.on("response", note);
			stream.on("trailers", note);
			stream.on("data", () => {
				welcomed = true;
			});
			let closed = false;
			stream.on("close", () => {
				closed = true;
			});
			counter += 1;
			stream.write(hello(`diff-${counter}`));
			const deadline = Date.now() + untilWaitMs;
			while (!welcomed && !closed && Date.now() < deadline) await sleep(2);
			if (!welcomed) throw new Error("没有收到 Welcome");
			for (const step of steps) {
				if ("write" in step) stream.write(step.write);
				else if ("end" in step) stream.end();
				else if ("cancel" in step) stream.close(http2Constants.NGHTTP2_CANCEL);
				else if ("wait" in step) await sleep(step.wait);
				else {
					const until = Date.now() + untilWaitMs;
					while (!step.until() && Date.now() < until) await sleep(2);
				}
			}
			const waited = Date.now() + (options.closeWaitMs ?? 1500);
			while (!closed && Date.now() < waited) await sleep(2);
			const outcome: Outcome = {
				closed,
				status,
				message,
				rst: closed ? stream.rstCode : undefined,
				handled: [],
				errors: [],
			};
			// 流关闭之后再给处理线程一点时间把剩下的记完。
			await sleep(20);
			outcome.handled = target.handled().slice(handledBefore);
			outcome.errors = target.errors().slice(errorsBefore);
			if (!closed) stream.close(http2Constants.NGHTTP2_CANCEL);
			return outcome;
		},
		close() {
			session.destroy();
		},
	};
}
