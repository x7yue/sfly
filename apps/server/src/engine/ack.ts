import { create } from "@bufbuild/protobuf";
import { ServerMessageSchema, type TaskResult } from "@sfly/proto";
import type { AgentConnection } from "../agents/agent-hub.js";

/** Ack 和 Nack 里任务编号的长度上限（同一条结果两边都发）。 */
export const MAX_TASK_ID_BYTES = 256;

/** 收到任务结果后回 Ack；编号超过上限就不回，`onSkipped` 收到编号的字节数（不带内容）。 */
export function sendAck(
	conn: AgentConnection,
	result: Pick<TaskResult, "taskId" | "attempt">,
	onSkipped?: (event: { agent: string; bytes: number }) => void,
): void {
	const bytes = Buffer.byteLength(result.taskId, "utf8");
	if (bytes > MAX_TASK_ID_BYTES) {
		onSkipped?.({ agent: conn.name, bytes });
		return;
	}
	conn.send(
		create(ServerMessageSchema, {
			body: { case: "ack", value: { taskId: result.taskId, attempt: result.attempt } },
		}),
	);
}
