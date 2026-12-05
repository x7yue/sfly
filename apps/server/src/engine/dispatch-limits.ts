import { MAX_SERVER_MESSAGE_BYTES } from "@sfly/schema";

/** 一轮最多处理多少个排队任务。 */
const DISPATCH_MAX_ATTEMPTS_PER_STEP = 32;

/** 一轮派发的消息累计大小上限（字节）。 */
const DISPATCH_MAX_CONTENT_BYTES_PER_STEP = 16 * 1024 * 1024;

/** 失败说明里逐输入列大小用的扫描额度（`DiagnosticBudget`）。 */
const DIAGNOSTIC_SHARD_BYTES = 2 * MAX_SERVER_MESSAGE_BYTES;

/** 写库前对一项输入的处理（打码、比较、序列化）相当于把它的打码工作量再乘这么多遍。 */
export const POST_PASSES = 8;

/** 一项输入打码处理的工作量上限。 */
const MASK_UNITS_PER_ITEM = 2 * MAX_SERVER_MESSAGE_BYTES;

/** 一轮里写库前输入处理的累计上限：和消息累计大小按同一比例。 */
const POST_UNITS_PER_STEP = POST_PASSES * DISPATCH_MAX_CONTENT_BYTES_PER_STEP;

/** 一轮里「Agent」类型输入的引用项累计上限。 */
const DISPATCH_MAX_REFERENCE_ITEMS_PER_STEP = 512;

/** 派发的各项上限；生产用上面的常数，测试可以换成很小的值。 */
export interface DispatchLimits {
	attempts: number;
	contentBytes: number;
	diagnosticBytes: number;
	referenceItems: number;
	maskUnits: number;
	postUnits: number;
	/** 一条派发消息编码后最多多少字节（Agent 一次能收的大小）。 */
	messageBytes: number;
}

export const DEFAULT_DISPATCH_LIMITS: DispatchLimits = {
	attempts: DISPATCH_MAX_ATTEMPTS_PER_STEP,
	contentBytes: DISPATCH_MAX_CONTENT_BYTES_PER_STEP,
	diagnosticBytes: DIAGNOSTIC_SHARD_BYTES,
	referenceItems: DISPATCH_MAX_REFERENCE_ITEMS_PER_STEP,
	maskUnits: MASK_UNITS_PER_ITEM,
	postUnits: POST_UNITS_PER_STEP,
	messageBytes: MAX_SERVER_MESSAGE_BYTES,
};
