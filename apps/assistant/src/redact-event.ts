import { AssistantEvent } from "@sfly/schema";
import { compileShape, type Masker, maskByShape } from "./mask-shape.js";

/**
 * 助手事件里登记为协议的普通字符串叶子（`<分支>.<路径>`）：值由系统生成，不是用户或模型的文本，打码时不动。
 * 枚举、字面值、uuid 由类型自动归协议；别的字符串都是自由文本。
 * - `user_message.author_user_id`：控制面用户表的主键（助手服务不发这个事件，控制面用同一个函数时用得上）；
 * - `platform/commit.hash`：git 的对象号。
 */
export const PROTOCOL_PATHS: ReadonlySet<string> = new Set([
	"user_message.author_user_id",
	"platform/commit.hash",
]);

const compiled = compileShape(AssistantEvent, PROTOCOL_PATHS);

/** 助手事件在发出、落盘之前按值打码：按事件模式只处理自由文本，协议值不动。 */
export function redactEvent<T>(masker: Masker, event: T, onFallback?: (where: string) => void): T {
	if (masker.empty) return event;
	return maskByShape(compiled.shape, event, masker, onFallback) as T;
}
