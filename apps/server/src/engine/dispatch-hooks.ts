import type { ResolveBudget } from "@sfly/orchestration";
import type { ServerMessage } from "@sfly/proto";
import type { AgentRef } from "../agents/agent-ref.js";
import type { Tx } from "../db/database.js";
import type { MaskTally } from "../logs/secrets.js";
import type { AssignFields, WireCount } from "./assign-size.js";
import type { DispatchLimits } from "./dispatch-limits.js";
import type { TaskRow } from "./step.js";

/** 一批处理完之后的工作量（探针用）。 */
export interface RoundStats {
	agent: AgentRef;
	/** 处理的项数（派发、失败、排队超时）。 */
	items: number;
	/** 整条消息大小的累计记账值（UTF-8 字节）。 */
	accountedBytes: number;
	/** 派发前的检查实际读过的 UTF-16 码元数之和。 */
	l1Units: number;
	/** 输入序列化之前的有界扫描的工作量之和（读过的码元数加访问的值个数）。 */
	inputsScanWork: number;
	/** `JSON.stringify` 实际生成的字符数之和。 */
	stringifyChars: number;
	/** 构造派发消息对象（含生成任务令牌）的工作量：消息的字节数之和。 */
	buildBytes: number;
	/** 提交前精确编码输出的字节数之和。 */
	l2Bytes: number;
	/** 输入打码处理访问的值和字符数之和。 */
	maskUnits: number;
	/** 失败说明的诊断扫描用掉的额度。 */
	diagnosticSpent: number;
	/** 「Agent」类型输入的引用项累计。 */
	referenceItems: number;
	/** 因为后面还有排队的任务、登记了后续事件。 */
	continuation: "scheduled" | "none" | "suppressed";
}

/**
 * 派发协议里留给测试的注入口：默认不设，行为不变。
 */
export interface DispatchHooks {
	/** 各项上限；只给要换的。 */
	limits?: Partial<DispatchLimits>;
	/** 派发前数消息大小的函数；换成少算的版本可以让精确检查成为唯一拦住的一道。 */
	wireBytes?: (assign: AssignFields, tokenBytes: number, limit: number) => WireCount;
	/** 取这台 Agent 排队任务的队首。 */
	loadQueuedHead?: (tx: Tx, agent: AgentRef, limit: number) => Promise<TaskRow[]>;
	/** 生成任务令牌。 */
	newTaskToken?: () => string;
	/** 把派发消息编码成字节。 */
	encode?: (message: ServerMessage) => Uint8Array;
	/** 每一批结束（事务提交、登记后续事件之后）调用。 */
	afterRound?: (stats: RoundStats) => void;
	/** 返回 true 的任务，准备失败时不调用 `failTask`（模拟缺陷：处理过的项仍在排队）。 */
	skipFailTask?: (task: TaskRow) => boolean;
	/** 输入打码处理之后调用；可以往 `tally.units` 上加，超过上限的按超限处理（测试用）。 */
	afterMask?: (tally: MaskTally, inputs: Record<string, unknown>) => void;
	/** 预留运行节点输入总量之后、写入之前调用（测试用：在这里让写入失败，验证预留一起回滚）。 */
	afterReserve?: (runId: string) => void | Promise<void>;
	/** 解析任务输入之后（成功或失败）调用。 */
	afterResolve?: (budget: ResolveBudget) => void;
	/** 一次触发用的解析设置；给了就用它（测试用）。 */
	newTriggerBudget?: () => ResolveBudget;
	/** 控制面要写的一行错误日志；给了就先交给它（测试收集用）。 */
	log?: (message: string) => void;
	/** Agent 上线之前调用（测试用）。 */
	beforeOnline?: (agent: AgentRef) => void | Promise<void>;
	/** Agent 上线处理结束之后调用，不管成功与否（测试用）。 */
	afterOnline?: (agent: AgentRef) => void;
	/** 登记了一个后续事件之后调用，参数是此刻已登记、还没开始的个数。 */
	onContinuationScheduled?: (agent: AgentRef, pending: number) => void;
}

/** 上线处理前后的两个回调。 */
export type OnlineHooks = Pick<DispatchHooks, "beforeOnline" | "afterOnline">;
