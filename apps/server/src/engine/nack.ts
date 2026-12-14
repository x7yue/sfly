import { create } from "@bufbuild/protobuf";
import { ServerMessageSchema, type TaskResult } from "@sfly/proto";
import type { AgentConnection } from "../agents/agent-hub.js";
import { MAX_TASK_ID_BYTES } from "./ack.js";

/**
 * 拒收一条任务结果、而且它再发一次也不会被接受时回 Nack（#1231，判据见 `result-rejection.ts`）：
 * Agent 收到后把这条结果从台账里拿掉、不再重发。编号超过上限就不回、返回 false，`onSkipped` 收到编号的
 * 字节数（不带内容）。
 */
export function sendNack(
	conn: AgentConnection,
	result: Pick<TaskResult, "taskId" | "attempt">,
	reason: string,
	onSkipped?: (event: { agent: string; bytes: number }) => void,
): boolean {
	const bytes = Buffer.byteLength(result.taskId, "utf8");
	if (bytes > MAX_TASK_ID_BYTES) {
		onSkipped?.({ agent: conn.name, bytes });
		return false;
	}
	conn.send(
		create(ServerMessageSchema, {
			body: { case: "nack", value: { taskId: result.taskId, attempt: result.attempt, reason } },
		}),
	);
	return true;
}
