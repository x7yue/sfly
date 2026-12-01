/** 看管 pi 的会话管理（sessions.ts）用的上限、计时和选项。 */

import { ASSISTANT_TURN_MAX_MS } from "@sfly/schema";
import type { AgentClient } from "./agent.js";
import type { EventBus } from "./bus.js";
import type { Clock } from "./clock.js";
import type { ModelGate } from "./model-health.js";

export const TURN_LIMITS = {
	/** 一轮最多调用模型的次数（数 pi 的 `turn_start`，第 41 次之前结束）。 */
	modelCalls: 40,
	/** 一轮最长的时间（协议里的 {@link ASSISTANT_TURN_MAX_MS}：控制面的会话令牌按它定有效期）。 */
	durationMs: ASSISTANT_TURN_MAX_MS,
} as const;

/**
 * 同时活着的 pi 进程数的上限：最多 8 个，空闲 {@link IDLE_RECLAIM_MS} 的会被回收。助手容器的内存按完整会话的峰值留、
 * 再加续传缓冲，**数字只写在一处**：用户文档「部署助手和工作台」（`docs/guide/deploy-assistant.md`）的「助手容器的内存」；这里、`apps/assistant/README.md`、
 * `deploy/docker-compose.yml` 都引用它，不另写。
 */
export const MAX_PROCESSES = 8;

/**
 * 一个会话没有在做的一轮、这么久没有收到发给它的命令，就回收它的 pi 进程（#545，15 分钟）：空闲的 pi 进程常驻不少内存，
 * 会话是一直开着的，不回收的话助手容器的内存只增不减。下一条命令用同一条启动命令从会话文件恢复，冷启动比一个模型请求短得多
 * （#539 第 9 题），回收的代价很小。
 */
export const IDLE_RECLAIM_MS = 15 * 60 * 1000;

/**
 * 中止记号（协议「一轮的状态」）：每个会话一个只增不减的轮次，轮次不大于它的 `prompt` 都以 `stopped` 结束。十分钟没有被提高就过期，
 * 同时记着记号的会话数有上限（满了丢最早的）：过期和上限只为不让记号无限增长。
 */
export const ABORT_MARK_TTL_MS = 10 * 60 * 1000;
export const ABORT_MARK_LIMIT = 1000;

/**
 * 一轮结束时的提交最多用多久；停止一轮时再受「离 T0 加 {@link ASSISTANT_STOP_WAIT_MS} 还剩多少」限制：控制面在那之后会自己补结局、
 * 丢掉晚到的事件（协议「停止一轮」），所以剩下的时间不够（不到 {@link MIN_COMMIT_BUDGET_MS}）就不做，留给下一轮开始之前。
 * **提交已经在进行时才收到停止**（用户停止、结束会话）：期限缩到「收到的这一刻加 {@link ASSISTANT_STOP_WAIT_MS} 减余量」，
 * 不然一个卡住的提交会让这一轮的 `turn_end` 晚于控制面自己补结局的时间。
 */
export const COMMIT_BUDGET_MS = 30_000;
export const MIN_COMMIT_BUDGET_MS = 2_000;
/**
 * 停止一轮时给发结局留的余量：放弃提交之后还要删临时仓库（最多等半秒）、发事件，加上控制面那一头计时比这里早起一个来回的网络时间。
 */
export const COMMIT_STOP_MARGIN_MS = 2_000;
/** 一轮开始前整理工作区（初始化、补提交）最多用多久；超过了这一轮照常开始。 */
export const PREPARE_BUDGET_MS = 60_000;

/** 模型没给超时的命令用多少秒：和一轮的时间上限一样（到了上限这一轮反正要结束）。 */
export const DEFAULT_COMMAND_TIMEOUT_SECONDS = TURN_LIMITS.durationMs / 1000;

export interface SessionManagerOptions {
	dataDir: string;
	modelsFile: string;
	model: string | undefined;
	/** `[node, <pi 的命令行入口>]`；测试里换成假的 pi。 */
	piArgv: string[];
	extension: string;
	skillsDir: string;
	/** 一轮开头在工作台上建 skill 目录的命令的超时，默认 10 秒（skills.ts，测试里改短）。 */
	skillSetupTimeoutMs?: number;
	hostEnv: NodeJS.ProcessEnv;
	bus: EventBus;
	/**
	 * 新的一轮能不能开始之前问的：模型没有配置、或者上次试连连不上时返回 503 的原因（#548，`ModelHealth.gate`）。不给就不检查
	 * （测试里单独看看管 pi 的那部分时）。
	 */
	modelGate?: () => ModelGate | undefined;
	/** 连到一台 Agent 的能力端口；`log` 是认不出的错误的原文的去处（带工作台的地址）。 */
	connect: (address: string, ticket: string, log?: (line: string) => void) => AgentClient;
	/** 助手服务的日志。写进去的原文（上游的错误、连接上的报错）先经 `#forLog`。 */
	log: (message: string) => void;
	limits?: { modelCalls: number; durationMs: number };
	maxProcesses?: number;
	/** 结束进程的宽限，默认协议的 `ASSISTANT_PROCESS_KILL_GRACE_MS`。 */
	killGraceMs?: number;
	/** 停止一轮时等 `agent_settled` 的时间，默认协议的 `ASSISTANT_ABORT_SETTLE_MS`。 */
	abortSettleMs?: number;
	/** 停止一轮的硬上限，默认协议的 `ASSISTANT_STOP_WAIT_MS`。 */
	stopWaitMs?: number;
	/** 一轮结束时的提交、一轮开始前整理工作区最多用多久（测试里改短）。 */
	commitBudgetMs?: number;
	prepareBudgetMs?: number;
	/** 计时（测试里换成手动推进的时钟）。 */
	clock?: Clock;
	/**
	 * pi 进程的临时目录建在这下面（每个进程一个，`TMPDIR`），默认容器自己的临时目录下的 `sfly-assistant-<数据目录的哈希>/`：
	 * 截断输出的全文按「两边路径相同」传到工作台上同一个路径，工作台上 `/tmp` 一定在、谁都能写；它也不该占数据卷。
	 * 按数据目录分开：本机起两个助手服务时，后起的启动清理不删先起的那个的；同一个数据目录重启后认得出上次留下的。
	 * 哈希按数据目录的绝对路径算，不解析符号链接：经符号链接和经真实路径起会算出两个目录；容器里数据目录固定（`/data`），
	 * 不会这样。
	 */
	tmpRoot?: string;
}
