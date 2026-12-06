import { TOKEN_PREFIXES } from "./http/tokens.js";

/** Agent 收一条消息的大小上限，和 `agent/src/handshake.rs` 里的一致。 */
export const MAX_SERVER_MESSAGE_BYTES = 4 * 1024 * 1024;

/** 任务凭据原值里随机部分的字节数（原值是 `TOKEN_PREFIXES.task` 加这么多字节的十六进制）。 */
export const TASK_TOKEN_RANDOM_BYTES = 24;

/** 任务凭据原值的字符数：下发消息里的令牌是固定长度。 */
export const TASK_TOKEN_LENGTH = TOKEN_PREFIXES.task.length + 2 * TASK_TOKEN_RANDOM_BYTES;

/** 运行节点输入总量的上限。 */
export const DEFAULT_RUN_NODE_INPUT_LIMIT_BYTES = 64 * 1024 * 1024;

/** 运行存下的节点结果总量的上限。 */
export const DEFAULT_RUN_NODE_OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024;
