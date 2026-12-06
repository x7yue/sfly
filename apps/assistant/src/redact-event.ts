import { AssistantEvent } from "@sfly/schema";
import { compileShape, type Masker, maskByShape } from "./mask-shape.js";

/** 助手事件里登记为协议的普通字符串叶子（`<分支>.<路径>`）。 */
export const PROTOCOL_PATHS: ReadonlySet<string> = new Set([
	"user_message.author_user_id",
	"platform/commit.hash",
]);

const compiled = compileShape(AssistantEvent, PROTOCOL_PATHS);

/** 助手事件在发出、落盘之前按值打码。 */
export function redactEvent<T>(masker: Masker, event: T, onFallback?: (where: string) => void): T {
	if (masker.empty) return event;
	return maskByShape(compiled.shape, event, masker, onFallback) as T;
}
