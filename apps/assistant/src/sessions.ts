import { createHash } from "node:crypto";
import {
	createWriteStream,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	ASSISTANT_ABORT_SETTLE_MS,
	ASSISTANT_STOP_WAIT_MS,
	ASSISTANT_TURN_MAX_MS,
	type AssistantErrorCode,
	type AssistantEvent,
	type ErrorClass,
	type PromptCommandBody,
	SessionId,
	type SteerCommandBody,
	type TurnLimit,
	type TurnOutcome,
} from "@sfly/schema";
import { type AgentClient, WORKBENCH_UNREACHABLE, WorkbenchError } from "./agent.js";
import type { EventBus } from "./bus.js";
import { type Clock, realClock, type Timer } from "./clock.js";
import { type LaunchPaths, prepareLaunch, writeContextFile } from "./launch.js";
import type { ModelGate } from "./model-health.js";
import { modelEnvRefs } from "./models.js";
import { describeError } from "./output.js";
import { KILL_GRACE_MS, PiProcess } from "./pi-process.js";
import { RecordedCommits } from "./recorded-commits.js";
import { forLog, Redactor } from "./redact.js";
import { mirrorSkillsLocally, workbenchSkillsDir, writeTurnSkills } from "./skills.js";
import { StartError } from "./start-error.js";
import { quote, type Steer, SteerBook } from "./steers.js";
import { summarize, Transcript } from "./transcript.js";
import { TurnTranslator } from "./translate.js";
import type { TurnConfig } from "./turn-config.js";
import type { UpstreamError } from "./upstream-error.js";
import {
	type CommitEvent,
	commitChanges,
	commitEventBody,
	ensureRepository,
	PLATFORM_IDENTITY,
} from "./workspace.js";

/**
 * 看管 pi 进程和一轮（#540）：一个会话一个 pi 进程（RPC 模式），一轮从 `prompt` 开始，到 pi 报告 `agent_settled`、
 * 到了上限、被停止或 pi 进程退出为止，以一条 `turn_end` 结束。
 *
 * - 先回应 `prompt`（已接受），再去拉起 pi：控制面等回应只等 10 秒，冷启动（#539 第 9 题最慢 2.6 秒）加第一次调模型
 *   不能算在里面。拉起失败、写不了工作台上的 skill，这一轮以 `failed` 结束。
 * - 「可以打断助手」（#544）照协议（`@sfly/schema` 的 assistant-protocol.ts 文件头）做：一轮的四种状态（没有一轮、在做、在停止、
 *   在停止又有一轮在等）和每条命令在各状态下的回应；中止记号是只增不减的轮次；停止一轮（用户停止、到了上限、结束会话）
 *   从决定结束的那一刻起算，先 `clear_queue`、`abort`，等 `agent_settled`，等不到才结束进程；插话按交出的顺序认送到，
 *   没送到的在 `turn_end` 之前各发一条 `steer_dropped`。依赖 pi 的几条行为是 rpcprobe 第 11 到 17 题实测过的（evals/assistant）。
 * - 每一轮的上限在这里执行，模型够不着：{@link TURN_LIMITS}。到了就照「停止一轮」结束这一轮，以 `limit` 结束；会话还能接着说。
 * - 同时活着的 pi 进程数有上限（{@link MAX_PROCESSES}）。到了上限时，先关掉最久没用的**空闲**进程（关 stdin：
 *   它没有在做的一轮，#539 第 8 题）；没有空闲的就拒绝（503 `process_limit`，控制面把这一轮记成 `failed`）。
 *   为了回收而关 stdin 只对空闲的进程做（一轮进行中关了，pi 不等这一轮做完）。
 * - **闲置回收**（#545）：会话没有在做的一轮（没有在做、在停止的，也没有排队的插话：它们都属于一轮，`turn_end` 发出之前这一轮就还在）、
 *   {@link IDLE_RECLAIM_MS} 没有收到发给它的命令（`prompt`、`steer`、`abort`、`end` 都算，最后一轮结束的时刻也算）就关掉它的 pi 进程，
 *   走和「到了上限关最久没用的空闲进程」同一条路（{@link SessionManager.#close}：关 stdin，10 秒后 SIGTERM，再 10 秒后 SIGKILL）。
 *   关到一半（stdin 已关、进程还没退出）来了新的命令：`prompt` 登记之后等旧进程退出再用同一条启动命令起新的（不往关掉的 stdin 写，
 *   不同时有两个 pi 写同一个会话文件），最多等 {@link ASSISTANT_STOP_WAIT_MS}，等不到这一轮以 `failed` 结束；别的命令照常回应
 *   （`steer` 因为没有一轮在做回 409）。
 * - **恢复**（#545）：下一条 `prompt` 到来、没有活着的进程时用同一条启动命令（`--session-dir` + `--session-id`）起 pi，pi 从会话文件
 *   恢复上下文。**pi 1.6.0 读不了会话文件时不报错退出，而是悄悄开一个空会话**（会话文件读不了、头部坏了、工作目录对不上、目录没了
 *   都是，#545 P 在真的 pi 上逐种试过），模型丢了上下文、人不知道。所以起来之后问一次 `get_state`：这个会话之前说过话
 *   （{@link Transcript}：助手服务自己记的对话）而 pi 的 `messageCount` 是 0，就算恢复不了：关掉这个 pi，把 `pi-session/` 挪到
 *   `pi-session.broken/`（只留最近一份，排查用），起一个新的会话，把之前的话整理成摘要放在这一轮第一句前面（{@link summarize}），
 *   时间线补一条 `notice`（`context_reset`，**只写条数，没有对话原文**）。**摘要只进 pi：不进任何事件、日志，不发给控制面。**
 *   只认「一条也没恢复」；pi 自己跳过坏行、恢复了一部分时认不出来（pi 不告诉我们丢了几行）。
 * - secret 环境变量的值在发出事件、写下 pi 的原始事件、写日志之前按值打码（redact.ts）。
 * - 工作区的提交（#546，workspace.ts）：一轮开始、把 `prompt` 交给 pi 之前，保证工作区是 git 仓库（不是就初始化），这一轮之前留下的
 *   改动（会话开始之前就在的、上一轮被打断或提交没做成的）先单独提交；一轮以任何结局结束时（`turn_end` 之前）提交这一轮的改动，
 *   发 `platform`（`commit`）事件。这一轮改了什么按平台上次记下的提交算（{@link RecordedCommits}），不看模型自己的 `HEAD`。
 *   连不上工作台、提交不成的，记日志，这一轮照常结束（留给下一轮开始前）。提交的命令不带会话令牌。
 */

export const TURN_LIMITS = {
	/** 一轮最多调用模型的次数（数 pi 的 `turn_start`，第 41 次之前结束）。 */
	modelCalls: 40,
	/** 一轮最长的时间（协议里的 {@link ASSISTANT_TURN_MAX_MS}：控制面的会话令牌按它定有效期）。 */
	durationMs: ASSISTANT_TURN_MAX_MS,
} as const;

/**
 * 同时活着的 pi 进程数的上限：最多 8 个，空闲 {@link IDLE_RECLAIM_MS} 的会被回收。助手容器的内存按完整会话的峰值留、
 * 再加续传缓冲，**数字只写在一处**：仓库根目录 `README.md` 的「助手容器的内存」；这里、`apps/assistant/README.md`、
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
const COMMIT_STOP_MARGIN_MS = 2_000;
/** 一轮开始前整理工作区（初始化、补提交）最多用多久；超过了这一轮照常开始。 */
export const PREPARE_BUDGET_MS = 60_000;

/** 模型没给超时的命令用多少秒：和一轮的时间上限一样（到了上限这一轮反正要结束）。 */
const DEFAULT_COMMAND_TIMEOUT_SECONDS = TURN_LIMITS.durationMs / 1000;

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

/** 助手服务结束这一轮的结局（停止、上限、结束会话、探不通工作台、等不到旧的进程……）。 */
interface Ending {
	outcome: TurnOutcome;
	reason: string;
	limit?: TurnLimit;
	errorClass?: ErrorClass;
}

/** 一轮「在停止」（协议「停止一轮」）：从决定结束的那一刻（T0）起的几样东西。 */
interface Stopping {
	ending: Ending;
	/** T0：决定结束这一轮的那一刻（助手服务自己的时钟）。 */
	t0: number;
	/** `clear_queue` 回应了（这之后还在 pi 队列里的插话是确定没送到的）。 */
	cleared: boolean;
	/** 等不到 `agent_settled`，开始结束 pi 进程了。 */
	killing: boolean;
	/** T0 加等 `agent_settled` 的时间、T0 加硬上限。 */
	timers: Timer[];
	/** 收到了 `end`：这一轮的 `turn_end` 发出之后关闭 pi 进程。 */
	closeAfter: boolean;
}

interface Turn {
	number: number;
	startedAt: number;
	body: PromptCommandBody;
	translator: TurnTranslator;
	/** 用时的上限。 */
	timer: Timer | undefined;
	/** 这一轮的插话（steers.ts）。 */
	steers: SteerBook;
	/** 这一轮的 `prompt` 写给了 pi：停止时要 `clear_queue`、`abort`。 */
	prompted: boolean;
	/** pi 接受了 `prompt`：之后的插话直接交给 pi，之前收下的按收到的顺序交出去。 */
	accepted: boolean;
	/** 这一轮自己的 `prompt` 那条用户消息出现过了（之后的用户消息才是插话送到）。 */
	promptSeen: boolean;
	/** pi 报告过 `agent_settled`：没有东西在跑。 */
	settledByPi: boolean;
	/** 「在停止」：见 {@link Stopping}。 */
	stop: Stopping | undefined;
	ended: boolean;
	/** 这一轮的工作台（能力端口的地址）：工具结果说工作台连不上时，助手服务自己探它。 */
	address: string;
	/** 这一轮的工作台的名字：给人看的原因里写它，不写地址。 */
	workbenchName: string;
	/** 正在探工作台（不重复探）。 */
	probing: boolean;
	/** 探的时候 pi 报告停下来了：探完再定结局。 */
	settled: Record<string, unknown> | undefined;
	/** 开始前整理工作区时的取消（这一轮被停止、结束时用）。 */
	prepare: AbortController | undefined;
	/** 结束时在进行的提交（取消、期限）：助手服务退出、收到停止时用；没有在提交时 undefined。 */
	commit: CommitRun | undefined;
	/** 结局已经定了、正在提交：提交做完发 `turn_end`。没有在提交时 undefined。 */
	concluding: Promise<void> | undefined;
}

/** 一轮结束时的提交（{@link SessionManager.#commitTurn}）：要发的 `platform`（`commit`）事件，和没有改动时工作区里的嵌套仓库（#786）。 */
interface TurnCommit {
	event?: CommitEvent;
	nested?: { paths: string[]; more: boolean };
}

/** 一轮结束时在进行的提交：到了期限（`deadline`，时钟上的时刻）就取消；收到停止时期限可以缩短（{@link SessionManager.#shortenCommit}）。 */
interface CommitRun {
	controller: AbortController;
	deadline: number;
	timer: Timer | undefined;
}

interface Session {
	id: string;
	dir: string;
	redactor: Redactor;
	process: PiProcess | undefined;
	/** 这个进程是按哪个工作台、哪个工作区起的：换了就重起。 */
	startedFor: { workbench: string; workdir: string } | undefined;
	/** 被关掉的进程退出之前：新进程等它。 */
	closing: Promise<void> | undefined;
	/** SIGKILL 之后还没退出、不再复用的旧进程（硬上限到了的那一轮的）：之后的一轮等它退出再起新的。 */
	stuck: PiProcess | undefined;
	/** 这个会话自己正在关的进程（回收、换工作区、`end`）：新的一轮要等它们退出再起 pi，所以算上限时和要起的新进程算一个。 */
	closingOwn: Set<PiProcess>;
	/**
	 * 新起的、**恢复检查还没做完**的 pi（检查做完之前这一轮就被结束了留下的）：下一轮复用它之前先把检查补做完，不能直接交
	 * `prompt`。检查做完（或者没有什么可检查的）就清成 undefined。
	 */
	unverified: PiProcess | undefined;
	/**
	 * 恢复不了、换了新会话之后**欠着**的东西：`text` 是还没交给 pi 的摘要（只有 pi 接受了带它的 `prompt` 才清掉，没清掉之前
	 * 每一轮都带着），`notice` 是还没发出的 `context_reset` 通知（发一次就清掉）。跟着会话走、不跟着进程：欠着的时候 pi 被关了、
	 * 起了新的，新的也是空会话，照样要交。
	 */
	owed: { text: string | undefined; notice: string | undefined } | undefined;
	/** 现在这个 pi 进程的临时目录（`TMPDIR`）。 */
	tmpDir: string | undefined;
	/** 「在做」的一轮（协议「一轮的状态」）；{@link stopping} 也在时它是「在等」的第 k 轮，还没开始。 */
	turn: Turn | undefined;
	/** 「在停止」的一轮（第 m 轮）。 */
	stopping: Turn | undefined;
	/** 最近一次收到发给这个会话的命令、或者最近一轮结束的时刻：回收空闲进程的依据（{@link IDLE_RECLAIM_MS}），也是「最久没用」的排序。 */
	lastActive: number;
	/** 闲置回收的计时（只在有活着的进程、没有一轮的时候挂着）。 */
	idleTimer: Timer | undefined;
	/** 这个会话的对话记录（见 transcript.ts）。 */
	transcript: Transcript;
}

export type CommandResult =
	| { ok: true }
	| { ok: false; status: number; code: AssistantErrorCode; message: string };

/** @deprecated 叫 {@link CommandResult}。 */
export type PromptResult = CommandResult;

export class SessionManager {
	readonly #sessions = new Map<string, Session>();
	readonly #limits: { modelCalls: number; durationMs: number };
	readonly #maxProcesses: number;
	readonly #clock: Clock;
	readonly #settleMs: number;
	readonly #stopWaitMs: number;
	readonly #commitBudgetMs: number;
	readonly #prepareBudgetMs: number;
	/** 平台在每个工作区上次记下的提交号（助手服务自己的数据目录里）：一轮改了什么按它算。 */
	readonly #recorded: RecordedCommits;
	/**
	 * 工作区里没有没提交的改动：这个工作区最近一次的提交做成了（或者没有改动），或者刚初始化。**按工作区记**（工作台地址加路径，和
	 * {@link RecordedCommits} 的键一样），不按会话：同一个工作区上别的会话被打断、提交没做成留下的改动，这个会话下一轮开始前也要先单独提交，
	 * 不能记进它自己的那一轮。助手服务刚启动时没有记录、一轮开始时记成 false：下一轮开始前不是 true 就查一遍有没有留下的改动。
	 */
	readonly #clean = new Map<string, boolean>();
	/** 正在关的 pi 进程（关 stdin 之后、退出之前）。 */
	readonly #closing = new Set<PiProcess>();
	/** 中止记号：会话 ID → 中止到第几轮（见 {@link abort}）。按最近一次提高的先后排，满了丢最早的。 */
	readonly #abortMarks = new Map<string, { turn: number; at: number }>();

	/** 助手服务在退出：结束的一轮不再提交。 */
	#shuttingDown = false;

	/**
	 * 模型文件引用的环境变量的值（模型的密钥）：写日志时也打码。第一次用到时准备（{@link #modelSecretsRedactor}）；
	 * `null`：准备的时候出错了，之后日志里不写原文。
	 */
	#modelSecrets: Redactor | null | undefined;

	constructor(private readonly options: SessionManagerOptions) {
		this.#limits = options.limits ?? TURN_LIMITS;
		this.#maxProcesses = options.maxProcesses ?? MAX_PROCESSES;
		this.#clock = options.clock ?? realClock;
		this.#settleMs = options.abortSettleMs ?? ASSISTANT_ABORT_SETTLE_MS;
		this.#stopWaitMs = options.stopWaitMs ?? ASSISTANT_STOP_WAIT_MS;
		this.#commitBudgetMs = options.commitBudgetMs ?? COMMIT_BUDGET_MS;
		this.#prepareBudgetMs = options.prepareBudgetMs ?? PREPARE_BUDGET_MS;
		this.#recorded = new RecordedCommits(join(options.dataDir, "workspaces"));
		mkdirSync(join(options.dataDir, "sessions"), { recursive: true });
		this.#cleanLeftovers();
	}

	/**
	 * 上次（被强行结束时）留下的东西：每个 pi 进程的设置目录（里面有模型文件的副本）、每一轮的配置文件（里面有
	 * secret 环境变量的值的原文）、pi 的临时目录。正常退出时这些都已经删了；被 SIGKILL、容器被杀时会留下，启动时清掉。
	 */
	#cleanLeftovers(): void {
		const { dataDir } = this.options;
		rmSync(join(dataDir, "agents"), { recursive: true, force: true });
		rmSync(this.tmpRoot, { recursive: true, force: true });
		for (const id of readdirSync(join(dataDir, "sessions"))) {
			rmSync(join(dataDir, "sessions", id, "turn.json"), { force: true });
		}
	}

	/**
	 * 一段原文（上游的错误、工作台连接上的报错）写进日志之前：按这个会话的 secret 环境变量的值和模型文件引用的环境变量的值打码，
	 * 再按形状打码（`Authorization`、`Bearer`、地址里的用户名密码），截到上限（redact.ts 的 `forLog`）。
	 * 按模型密钥的值打码没准备好时（{@link #modelSecretsRedactor} 出错）不写原文，只写一句说明。
	 */
	#forLog(session: Session, text: string): string {
		const modelSecrets = this.#modelSecretsRedactor();
		if (modelSecrets === null)
			return "（原文没有写进日志：按模型密钥的值打码没有准备好，见前面的记录）";
		return forLog(text, [session.redactor, modelSecrets]);
	}

	/**
	 * 按模型文件引用的环境变量的值打码的 Redactor，第一次用到时准备（#917 复审）：
	 * - 读不了模型文件是预料之中的（模型没有配置时助手服务也照常启动，#548）：没有密钥可以按值打码，只按形状打码。
	 * - 准备打码器本身出错（找引用的变量、取值、`Redactor.add`）不吞：记一行（只写错误的类型：说明里可能带着值），返回 `null`，
	 *   之后写进日志的原文一律换成一句说明（{@link #forLog}）。不往上抛：调用方都在写日志（连接的日志回调、一轮开始失败的 catch），
	 *   抛出去会打断这一轮的收尾；也不在按值打码失效的状态下照常写原文。
	 */
	#modelSecretsRedactor(): Redactor | null {
		if (this.#modelSecrets !== undefined) return this.#modelSecrets;
		let models: string | undefined;
		try {
			models = readFileSync(this.options.modelsFile, "utf8");
		} catch {
			// 读不了模型文件：见上。
		}
		try {
			const redactor = new Redactor();
			if (models !== undefined) {
				const { names } = modelEnvRefs(models);
				// 只取自有的键（#917）：没设的 `toString` 这类名字读到的是原型上的函数。
				const { hostEnv } = this.options;
				redactor.add(
					names.map((name) => (Object.hasOwn(hostEnv, name) ? (hostEnv[name] ?? "") : "")),
				);
			}
			this.#modelSecrets = redactor;
		} catch (error) {
			this.#modelSecrets = null;
			const kind = error instanceof Error ? error.name : typeof error;
			this.options.log(
				`按模型密钥的值打码准备失败（${kind}）：之后日志里上游的错误、工作台连接上的报错都不写原文。这是助手服务的缺陷，请报告`,
			);
		}
		return this.#modelSecrets;
	}

	/** pi 进程的临时目录都在这下面（每个进程一个，`TMPDIR`）；见 {@link SessionManagerOptions.tmpRoot}。 */
	get tmpRoot(): string {
		if (this.options.tmpRoot) return this.options.tmpRoot;
		const instance = createHash("sha256").update(resolve(this.options.dataDir)).digest("hex");
		return join(tmpdir(), `sfly-assistant-${instance.slice(0, 12)}`);
	}

	/**
	 * 算进上限的 pi 进程：活着的、正在关的（被关掉的空闲进程退出之前），以及一轮已经开始、进程还在起的（占一个位置，
	 * 并发的几句话不会一起越过上限）。
	 */
	get activeProcesses(): number {
		let count = this.#closing.size;
		for (const s of this.#sessions.values()) {
			if (s.process ? !s.process.exited : s.turn && !s.turn.ended) count += 1;
		}
		return count;
	}

	get maxProcesses(): number {
		return this.#maxProcesses;
	}

	/**
	 * `POST /sessions/:id/prompt`（协议「`prompt` 的判断」，先后固定）：
	 * 1. 轮次不大于中止记号：202，以 `stopped` 结束，不起 pi；不改任何别的状态；
	 * 2. 这个会话有一轮「在做」（包括在等的第 k 轮）：409 `turn_running`；
	 * 3. 模型没有配置、或上次试连连不上（{@link SessionManagerOptions.modelGate}，#548）：503 `model_not_configured`、`model_unreachable`，
	 *    不登记、不起 pi；
	 * 4. 否则登记、202：没有一轮在停止就在后台开始；有的话等它的 `turn_end`（{@link #finish}）再开始。
	 * 503 只在登记之前决定（模型有问题、进程数满了）。
	 */
	prompt(sessionId: string, body: PromptCommandBody): CommandResult {
		// 会话 ID 拼进会话目录的路径（里面有 pi 的会话文件、对话记录）：HTTP 那一层已经按 UUID 检查过，这里再核对一次，
		// 直接调用也不会跳出 `<数据目录>/sessions/`。
		if (!SessionId.safeParse(sessionId).success) {
			return { ok: false, status: 400, code: "invalid_request", message: "会话 ID 不是 UUID" };
		}
		const session = this.#session(sessionId);
		this.#touch(session);
		if (body.turn <= this.#mark(sessionId)) {
			const turn = this.#newTurn(session, body);
			this.options.log(
				`会话 ${session.id} 第 ${body.turn} 轮：到之前已经收到针对它的中止，直接结束`,
			);
			queueMicrotask(() =>
				this.#end(session, turn, { outcome: "stopped", reason: "这一轮到之前已经要求停止了" }),
			);
			return { ok: true };
		}
		if (session.turn) {
			return { ok: false, status: 409, code: "turn_running", message: "这个会话已有一轮在做" };
		}
		// 模型没有配置、或上次试连连不上：503，不登记、不起 pi（登记之前决定，和进程数满了一样）。
		const blocked = this.options.modelGate?.();
		if (blocked) return { ok: false, ...blocked };
		const needsProcess = !session.stopping && (!session.process || session.process.exited);
		// 这个会话自己正在关的旧进程算在 `activeProcesses` 里，但新的进程要等它退出才起（`#waitClosed`），两个不会同时活着：算一个。
		const own = session.closingOwn.size;
		if (needsProcess && this.activeProcesses - own >= this.#maxProcesses && !this.#evictIdle()) {
			return {
				ok: false,
				status: 503,
				code: "process_limit",
				message: `同时活着的 pi 进程已经有 ${this.#maxProcesses} 个，都在做（或者正在关）`,
			};
		}
		session.redactor.add(Object.values(body.secret_env));
		if (!session.stopping) {
			// 登记之前写这一轮的配置：写不了就 503，这一轮没有登记。有一轮在停止时那一轮还在用它，开始时再写（#start）。
			try {
				this.#writeTurnConfig(session, body);
			} catch (error) {
				return {
					ok: false,
					status: 503,
					code: "start_failed",
					message: `写不了这一轮的配置：${error instanceof Error ? error.message : String(error)}`,
				};
			}
		}
		const turn = this.#newTurn(session, body);
		session.turn = turn;
		turn.timer = this.#clock.setTimeout(
			() =>
				this.#stop(session, turn, {
					outcome: "limit",
					reason: "这一轮用时到了上限",
					limit: "duration",
				}),
			this.#limits.durationMs,
		);
		if (session.stopping) {
			this.options.log(
				`会话 ${session.id} 第 ${turn.number} 轮：第 ${session.stopping.number} 轮还在停止，等它结束再开始`,
			);
		} else {
			void this.#start(session, turn, false);
		}
		return { ok: true };
	}

	#newTurn(session: Session, body: PromptCommandBody): Turn {
		return {
			number: body.turn,
			startedAt: this.#clock.now(),
			body,
			translator: new TurnTranslator(session.redactor),
			timer: undefined,
			steers: new SteerBook(),
			prompted: false,
			accepted: false,
			promptSeen: false,
			settledByPi: false,
			stop: undefined,
			ended: false,
			address: body.workbench.address,
			workbenchName: body.workbench.name,
			probing: false,
			settled: undefined,
			prepare: undefined,
			commit: undefined,
			concluding: undefined,
		};
	}

	/**
	 * `POST /sessions/:id/steer`（协议「插话」）：只有第 `turn` 轮「在做」才收下（包括 pi 还没拿到 `prompt`、在等旧的一轮的时候：
	 * 先留着，`prompt` 交给 pi 之后按收到的顺序交出去），其余 409 `no_turn_running`。同一个 `message_id` 再来只算一次。
	 * 收下之后先发一份含它的 `steer_queue`。
	 */
	steer(sessionId: string, body: SteerCommandBody): CommandResult {
		const session = this.#sessions.get(sessionId);
		if (session) this.#touch(session);
		const turn = session?.turn;
		if (!session || !turn || turn.number !== body.turn || turn.stop || turn.ended) {
			return {
				ok: false,
				status: 409,
				code: "no_turn_running",
				message: `第 ${body.turn} 轮没有在做`,
			};
		}
		if (!turn.steers.accept(body.message_id, body.text)) return { ok: true };
		this.#emitQueue(session, turn);
		if (turn.accepted) this.#handOver(session, turn);
		return { ok: true };
	}

	/**
	 * `POST /sessions/:id/end`（协议「结束会话」）：收到就回（202），在后台按状态处理：没有一轮就关闭 pi 进程；有一轮在做就照
	 * 「停止一轮」结束它（`stopped`，会话结束了），`turn_end` 发出之后关闭进程；在停止的等它停完再关；在等的那一轮立即 `stopped`。
	 * 不动中止记号，不删任何东西；不记着收到过 `end`。不认识的会话什么也不做。
	 */
	end(sessionId: string): void {
		const session = this.#sessions.get(sessionId);
		if (!session) return;
		this.#touch(session);
		const ending: Ending = { outcome: "stopped", reason: "会话结束了" };
		if (session.stopping) {
			if (session.stopping.stop) session.stopping.stop.closeAfter = true;
			if (session.turn) this.#end(session, session.turn, ending);
			return;
		}
		const turn = session.turn;
		if (turn) {
			this.#shortenCommit(turn);
			this.#stop(session, turn, ending);
			if (turn.stop && !turn.ended) {
				turn.stop.closeAfter = true;
				return;
			}
		}
		this.#close(session);
	}

	/** 中止记号：中止到第几轮（没有、过期了是 0）。 */
	#mark(sessionId: string): number {
		const mark = this.#abortMarks.get(sessionId);
		if (!mark) return 0;
		if (this.#clock.now() - mark.at > ABORT_MARK_TTL_MS) {
			this.#abortMarks.delete(sessionId);
			return 0;
		}
		return mark.turn;
	}

	/** 把记号提到 `turn`：只增不减（已经不小于它时不变，也不刷新过期）；总数有上限（满了丢最早的）。 */
	#raiseMark(sessionId: string, turn: number): void {
		if (this.#mark(sessionId) >= turn) return;
		this.#abortMarks.delete(sessionId);
		this.#abortMarks.set(sessionId, { turn, at: this.#clock.now() });
		while (this.#abortMarks.size > ABORT_MARK_LIMIT) {
			const oldest = this.#abortMarks.keys().next().value as string;
			this.#abortMarks.delete(oldest);
		}
	}

	/** 现在留着的记号数（测试用）。 */
	get abortMarks(): number {
		return this.#abortMarks.size;
	}

	/** 这个会话现在的 pi 进程号（诊断和测试用）；没有活着的进程时 undefined。 */
	pid(sessionId: string): number | undefined {
		const process = this.#sessions.get(sessionId)?.process;
		return process && !process.exited ? process.pid : undefined;
	}

	/**
	 * `POST /sessions/:id/abort`（协议「一轮的状态」的 `abort` 一列）：先把中止记号提到 `turn`（之后轮次不大于它的 `prompt`
	 * 都以 `stopped` 结束），再看状态：在做的一轮轮次不大于 `turn` 就照「停止一轮」结束它；在等的第 k 轮轮次不大于 `turn` 就
	 * **立即**以 `stopped` 结束（不起 pi）；在停止的照常停止；轮次比 `turn` 大的不动。重复调用无害。
	 */
	abort(sessionId: string, turn: number): void {
		this.#raiseMark(sessionId, turn);
		const session = this.#sessions.get(sessionId);
		if (session) this.#touch(session);
		const current = session?.turn;
		if (!session || !current || current.number > turn) return;
		// 这一轮已经结束、提交还在进行：停止的期限从现在起算，提交的期限不能超过它。
		this.#shortenCommit(current);
		const ending: Ending = { outcome: "stopped", reason: "用户停止了这一轮" };
		if (session.stopping) this.#end(session, current, ending);
		else this.#stop(session, current, ending);
	}

	/** 助手服务退出：在做的、在停止的一轮都以 `interrupted` 结束，直接结束全部 pi 进程（不等 `abort`）。 */
	async shutdown(): Promise<void> {
		// 退出时不提交（容器停止只给十几秒）：留给下一轮开始前。
		this.#shuttingDown = true;
		for (const session of this.#sessions.values()) {
			this.#clock.clearTimeout(session.idleTimer);
			session.idleTimer = undefined;
		}
		const ending: Ending = { outcome: "interrupted", reason: "助手服务停止了" };
		const concluding: Array<Promise<void>> = [];
		for (const session of this.#sessions.values()) {
			// 正在提交的不等了（留给下一轮开始前）：放弃提交，照原来的结局发 `turn_end`。
			for (const turn of [session.stopping, session.turn]) {
				turn?.commit?.controller.abort();
				turn?.prepare?.abort();
				if (turn?.concluding) concluding.push(turn.concluding);
			}
			if (session.stopping && session.turn) this.#end(session, session.turn, ending);
			const active = session.stopping ?? session.turn;
			if (!active || active.ended) continue;
			if (!active.stop) this.#beginStop(session, active, ending);
			if (!session.process || session.process.exited) this.#finish(session, active);
		}
		await Promise.all(concluding);
		await Promise.all([
			...[...this.#sessions.values()].map((session) => session.process?.terminate()),
			...[...this.#closing].map((process) => process.terminate()),
		]);
	}

	#session(id: string): Session {
		let session = this.#sessions.get(id);
		if (!session) {
			const dir = join(this.options.dataDir, "sessions", id);
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			session = {
				id,
				dir,
				redactor: new Redactor(),
				process: undefined,
				startedFor: undefined,
				closing: undefined,
				tmpDir: undefined,
				turn: undefined,
				stopping: undefined,
				stuck: undefined,
				closingOwn: new Set(),
				unverified: undefined,
				owed: undefined,
				lastActive: this.#clock.now(),
				idleTimer: undefined,
				transcript: new Transcript(join(dir, "transcript.jsonl")),
			};
			this.#sessions.set(id, session);
		}
		return session;
	}

	/** `workdir`：这一轮的工作区。pi 在助手容器里同一个路径下运行，skill 也放在同一个位置（两边路径相同）。 */
	#paths(session: Session, workdir = ""): LaunchPaths {
		return {
			sessionDir: session.dir,
			cwd: workdir,
			skillsDir: workbenchSkillsDir(workdir),
			extension: this.options.extension,
			turnConfig: join(session.dir, "turn.json"),
			contextFile: join(session.dir, "context.md"),
		};
	}

	/** 这一轮交给扩展的配置：只有属主可读，这一轮结束时删掉。 */
	#writeTurnConfig(session: Session, body: PromptCommandBody): void {
		const config: TurnConfig = {
			address: body.workbench.address,
			ticket: body.workbench.ticket,
			workdir: body.workbench.workdir,
			env: { ...body.env, ...body.secret_env },
			defaultTimeoutSeconds: DEFAULT_COMMAND_TIMEOUT_SECONDS,
			secrets: session.redactor.values,
		};
		const path = this.#paths(session).turnConfig;
		rmSync(path, { force: true });
		writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
	}

	/**
	 * 开始这一轮：写这一轮的配置、准备进程（换了工作台或工作区就关掉重起；没有活着的就写 skill、起进程，插话设成「一次全送」）、
	 * 交 `prompt`。进程留着（上一轮 `abort` 之后、或者正常做完）时，交 `prompt` 之前先 `clear_queue` 一次：上一轮停止时
	 * 晚进队列的插话不会被这一轮送给模型（协议「停止一轮」，rpcprobe 第 13 题）。每一步之前看这一轮是不是已经被结束了。
	 */
	async #start(session: Session, turn: Turn, writeConfig: boolean): Promise<void> {
		const body = turn.body;
		const wanted = { workbench: body.workbench.name, workdir: body.workbench.workdir };
		let spawned = false;
		try {
			if (writeConfig) this.#writeTurnConfig(session, body);
			if (
				session.process &&
				!session.process.exited &&
				(session.startedFor?.workbench !== wanted.workbench ||
					session.startedFor?.workdir !== wanted.workdir)
			) {
				// 换了工作台或工作区：工具和系统提示里的路径是启动时定的，空闲的进程关掉重起。
				this.#close(session);
			}
			// 被关掉的进程退出之前不起新的：两个 pi 不同时写同一个会话文件。SIGKILL 之后还没退出的旧进程最多等
			// ASSISTANT_STOP_WAIT_MS，等不到这一轮以 failed 结束（和在停止的一轮后面等的那一轮同一个说法）。
			const stuck = session.stuck;
			if (stuck && !stuck.exited) {
				let timer: Timer | undefined;
				const gaveUp = await Promise.race([
					stuck.wait().then(() => false),
					new Promise<boolean>((resolve) => {
						timer = this.#clock.setTimeout(() => resolve(true), this.#stopWaitMs);
					}),
				]);
				this.#clock.clearTimeout(timer);
				if (turn.ended || turn.stop) return;
				if (gaveUp) {
					this.#end(session, turn, {
						outcome: "failed",
						reason: "上一轮的 pi 进程没有退出，所以这一轮没有开始",
					});
					return;
				}
			}
			// 回收到一半的进程（关了 stdin、还没退出）也一样：等它退出再起新的，不往关掉的 stdin 写。
			if (!(await this.#waitClosed(session, turn))) return;
			if (!session.process || session.process.exited) {
				const { name, address, ticket } = body.workbench;
				const agent = this.options.connect(address, ticket, (line) =>
					this.options.log(
						`会话 ${session.id} 第 ${turn.number} 轮：${this.#forLog(session, line)}`,
					),
				);
				await writeTurnSkills(agent, this.options, { name, workdir: body.workbench.workdir });
				if (turn.ended || turn.stop) return;
				this.#spawn(session, wanted);
				spawned = true;
				// 新起的进程在恢复检查做完之前是「没验过」的：这一轮在检查做完之前被结束时它留在会话上，下一轮复用它时补做。
				session.unverified = session.process;
				await this.#setSteeringMode(session);
			} else if (session.unverified !== session.process) {
				const cleared = await session.process.request({ type: "clear_queue" });
				const left = queued(cleared);
				if (left > 0) {
					this.options.log(
						`会话 ${session.id} 第 ${turn.number} 轮：交 prompt 之前 pi 的队列里还有 ${left} 句（上一轮停止时晚进队列的），丢掉`,
					);
				}
			}
			// 恢复：这个会话之前说过话，pi 却没有接上（悄悄开了个空会话）时，换新的会话、欠一份摘要（见文件头）。
			// 新起的、或者上一轮没来得及检查的进程都在这里检查；没检查完的不会直接交 `prompt`。
			if (!(await this.#restoreContext(session, turn, wanted))) return;
			// 交给 pi 之前：工作区是 git 仓库（不是就初始化），上一轮没能提交的改动先单独提交。
			await this.#prepareWorkspace(session, turn);
			const process = session.process;
			if (!process || process.exited || turn.ended || turn.stop) return;
			turn.prompted = true;
			// 这一轮开始改工作区了：做完提交之前它不算干净。
			this.#setClean(turn, false);
			// 欠着摘要的：放在这一轮第一句前面，pi 接受了才算交出去（下面）。
			const owed = session.owed?.text;
			const response = await process.request({
				type: "prompt",
				message: owed === undefined ? body.text : `${owed}\n${body.text}`,
			});
			// pi 接受了：摘要交出去了，不再欠。停止、结束的那一轮也算（pi 已经收下它，上下文在它那里）。
			if (response.success === true && owed !== undefined && session.owed?.text === owed) {
				session.owed = undefined;
			}
			if (spawned) {
				// 冷启动：从收到这句话到新起的 pi 接受它（写 skill、起进程、加载扩展、恢复会话）。
				this.options.log(
					`会话 ${session.id} 第 ${turn.number} 轮：新起的 pi 接受了这句话，冷启动 ${this.#clock.now() - turn.startedAt} 毫秒`,
				);
			}
			// 进程没了（写不进去、已经退出）：这一轮按进程退出的那条路收尾（interrupted）。
			if (turn.ended || response.gone === true) return;
			if (response.success !== true) {
				// 停止时 pi 恰好拒绝了这句话：pi 是空闲的，不用等 agent_settled、更不用结束进程，直接发结局。已经在结束进程
				// （等 agent_settled 超时、SIGTERM 发了）时不走这里：这一轮等进程退出时结束，在等的下一轮等它退出再开始（#677 复审）。
				// 等回应的时候这一轮可能已经进了停止（上面的判断在 await 之前，类型收窄不知道它会变）。
				const stop = turn.stop as Stopping | undefined;
				if (stop) {
					if (!stop.killing) this.#finish(session, turn);
					return;
				}
				this.#end(session, turn, {
					outcome: "failed",
					reason: `pi 没有接受这句话：${session.redactor.redact(String(response.error ?? ""))}`,
				});
				return;
			}
			turn.accepted = true;
			if (!turn.stop) this.#handOver(session, turn);
		} catch (error) {
			if (turn.ended) return;
			const raw = error instanceof StartError ? error.cause : error;
			this.options.log(
				`会话 ${session.id} 第 ${turn.number} 轮开始失败（工作台 ${body.workbench.name}，${body.workbench.address}）：${this.#forLog(session, raw instanceof Error ? raw.message : String(raw))}`,
			);
			if (turn.stop) {
				if (!turn.stop.killing) this.#finish(session, turn);
				return;
			}
			// 认得的才放行（#640）：写 skill 的那一步换好了说法（StartError），别的步骤（建工作区、镜像 skill、准备启动、
			// 给 pi 发请求）的原文是助手容器本机的错误、带容器里的路径，只进上面的日志。
			const shown =
				error instanceof StartError ? error.message : "助手服务内部出错（原文记在日志里）";
			this.#end(session, turn, {
				outcome: "failed",
				reason: `开始这一轮失败：${session.redactor.redact(shown)}`,
			});
		}
	}

	/** 连着发的几句插话一次送完（协议「插话」，rpcprobe 第 14 题）。每个新起的 pi 都要设。 */
	async #setSteeringMode(session: Session): Promise<void> {
		const mode = await session.process?.request({ type: "set_steering_mode", mode: "all" });
		// 写不进去（进程没了）不记：读着像 pi 拒绝了；进程退出的那条路自己会记、会收尾。
		if (mode && mode.success !== true && mode.gone !== true) {
			this.options.log(
				`会话 ${session.id}：设插话的模式失败：${this.#forLog(session, String(mode.error ?? ""))}`,
			);
		}
	}

	/**
	 * 等这个会话被关掉的进程退出（回收、换工作区、`end`）：返回 true 才能起新的 pi。返回 false：这一轮已经被结束或停止了，或者等了
	 * {@link ASSISTANT_STOP_WAIT_MS} 旧进程还没退出（SIGKILL 之后也没有，只有卡在不可中断的状态才会），这一轮以 `failed` 结束。
	 * 没有被关掉的进程时马上返回 true。
	 */
	async #waitClosed(session: Session, turn: Turn): Promise<boolean> {
		const closing = session.closing;
		if (!closing) return !(turn.ended || turn.stop);
		let timer: Timer | undefined;
		const gaveUp = await Promise.race([
			closing.then(() => false),
			new Promise<boolean>((resolve) => {
				timer = this.#clock.setTimeout(() => resolve(true), this.#stopWaitMs);
			}),
		]);
		this.#clock.clearTimeout(timer);
		if (turn.ended || turn.stop) return false;
		if (gaveUp) {
			this.#end(session, turn, {
				outcome: "failed",
				reason: "上一个 pi 进程（正在关闭）没有退出，所以这一轮没有开始",
			});
			return false;
		}
		return true;
	}

	/**
	 * 这个进程有没有接上这个会话之前的上下文（见文件头「恢复」），做完检查之前不能交 `prompt`。返回 false：这一轮已经结束了
	 * （被停止、进程退出、换不了新的会话），调用方什么也不做——**没检查完的进程留在 `session.unverified` 上，欠着的摘要留在
	 * `session.owed` 上**，下一轮接着做，不会悄悄丢上下文。
	 * - 已经验过的进程（`session.unverified` 不是它）：什么也不做；
	 * - 已经欠着摘要的（上一次换了新会话、摘要没交出去）：新会话是空的是已知的，不再检查，也不再挪目录；
	 * - 这个会话之前没有任何痕迹（对话记录里没有话、`pi-session/` 里没有文件）：没有可恢复的；
	 * - 否则问 pi 的 `get_state`：回了 `messageCount` 而且不是 0：恢复好了；回得认不出：照常往下做、记日志（不能因为认不出
	 *   就丢掉一个好好的会话）；是 0：换新的会话——关掉这个进程、挪开 `pi-session/`、再起一个，把之前的话整理成摘要记成
	 *   `owed`（`pi` 接受带它的 `prompt` 才清），**得出结论时**发一次 `context_reset`（只写条数；这一轮此刻已经停了就记在
	 *   `owed.notice` 上，下一轮补发），之后一定交出去。
	 * 「之前有痕迹」看三样：对话记录里有话、读到的只是末尾一段（更早的没读，不能说没有）、`pi-session/` 里有文件（这个版本之前
	 * 就有的会话没有对话记录：摘要是空的，也要让人知道上下文没了）。
	 */
	async #restoreContext(
		session: Session,
		turn: Turn,
		startedFor: { workbench: string; workdir: string },
	): Promise<boolean> {
		const process = session.process;
		if (session.unverified !== process) return this.#flushNotice(session, turn);
		const history = session.transcript.read();
		const traces =
			history.entries.length > 0 || !history.complete || this.#hasPiSessionFiles(session);
		if (!traces || session.owed !== undefined) {
			session.unverified = undefined;
			return this.#flushNotice(session, turn);
		}
		const state = await process?.request({ type: "get_state" });
		if (turn.ended || turn.stop) return false;
		// 进程没了：这一轮按进程退出的那条路收尾（interrupted）。
		if (!state || state.gone === true) return true;
		const count = (state.data as { messageCount?: unknown } | undefined)?.messageCount;
		if (state.success !== true || typeof count !== "number") {
			this.options.log(
				`会话 ${session.id} 第 ${turn.number} 轮：pi 的 get_state 没有给出 messageCount，认不出有没有接上之前的上下文，照常往下做`,
			);
			session.unverified = undefined;
			return true;
		}
		if (count > 0) {
			session.unverified = undefined;
			return true;
		}
		// 之前说过话（或者留下过会话文件）、pi 起来之后会话却是空的：pi 读不了会话文件时不报错、悄悄开一个空会话。
		this.options.log(
			`会话 ${session.id} 第 ${turn.number} 轮：这个会话之前留下过 ${history.entries.length} 条话${history.complete ? "" : "（还有更早的没读）"}，pi 起来之后会话是空的（没有接上之前的上下文），换新的会话、带摘要`,
		);
		this.#close(session);
		if (!(await this.#waitClosed(session, turn))) return false;
		try {
			this.#quarantine(session);
		} catch (error) {
			throw new StartError("之前的上下文没能恢复，也换不了一个新的会话文件", error);
		}
		this.#spawn(session, startedFor);
		// 新起的这个是空会话，已经知道了：不用再验；欠着摘要和通知，之后一定交出去（见 `owed`）。
		session.unverified = undefined;
		const summary = summarize(history, turn.number);
		session.owed = {
			text: summary?.text,
			notice: summary
				? `上下文没能从会话文件恢复，换成了之前对话的摘要（放进了最近的 ${summary.kept} 条话${summary.truncated ? "，更早的省略了" : ""}）；工作区里的文件不受影响，但助手看不到之前的工具调用和结果`
				: "上下文没能从会话文件恢复，换成了一个新的会话（之前没有留下对话记录，没有摘要可放）；工作区里的文件不受影响，但助手看不到之前的对话、工具调用和结果",
		};
		await this.#setSteeringMode(session);
		return this.#flushNotice(session, turn);
	}

	/**
	 * 欠着的 `context_reset` 通知：这一轮还在做就发出去（发一次），已经结束了（或者在停止了）就留着，下一轮补发。
	 * 返回这一轮还能不能往下做。没有欠着通知的、欠着的只是摘要的也一样返回。
	 */
	#flushNotice(session: Session, turn: Turn): boolean {
		if (turn.ended || turn.stop) return false;
		const owed = session.owed;
		if (owed?.notice !== undefined) {
			this.#emit(session, turn, { type: "notice", kind: "context_reset", message: owed.notice });
			owed.notice = undefined;
			// 没有摘要可交，也没有通知可发了：不再欠什么。
			if (owed.text === undefined) session.owed = undefined;
		}
		return true;
	}

	/** `pi-session/` 里有没有东西（这个会话以前存过会话文件）。目录不存在是没有；读不了、不是目录都算有。 */
	#hasPiSessionFiles(session: Session): boolean {
		try {
			return readdirSync(join(session.dir, "pi-session")).length > 0;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code !== "ENOENT";
		}
	}

	/**
	 * 把 pi 的会话目录挪到 `pi-session.broken/`（排查用，只留最近一份，挪的时候上一份删掉）：pi 起来时在里面找不到这个会话
	 * （读不了、坏了、工作目录对不上），之后它再起也是新的；挪开之后新的会话文件在干净的目录里。目录本来就不在：什么也不做。
	 */
	#quarantine(session: Session): void {
		const dir = join(session.dir, "pi-session");
		const aside = join(session.dir, "pi-session.broken");
		// 没有东西可挪（目录不在）时不动上一份：上一份是排查用的，不能被一次什么也没挪的「换会话」删掉。
		try {
			lstatSync(dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		rmSync(aside, { recursive: true, force: true });
		renameSync(dir, aside);
	}

	/** 记一条模型见过的话（恢复不了时的摘要用）。写不了（磁盘满）只记日志（只有错误，没有话），不影响这一轮。 */
	#record(session: Session, turn: number, role: "user" | "assistant", text: string): void {
		try {
			session.transcript.append({ turn, role, text: session.redactor.redact(text) });
		} catch (error) {
			this.options.log(`会话 ${session.id}：写对话记录失败：${describeError(error)}`);
		}
	}

	/** 这个会话收到了一条命令（或者一轮结束了）：空闲计时从这一刻重新算，也是「最久没用」的依据。 */
	#touch(session: Session): void {
		session.lastActive = this.#clock.now();
	}

	/** 有活着的 pi 进程、没有在做的、在停止的一轮：可以回收。 */
	#isIdle(session: Session): boolean {
		return !!session.process && !session.process.exited && !session.turn && !session.stopping;
	}

	/**
	 * 空闲的进程挂上回收的计时（一轮结束时调用）：`lastActive` 加 {@link IDLE_RECLAIM_MS} 到点。之后收到命令时不动计时，到点时
	 * {@link SessionManager.#idleDue} 看 `lastActive`：新了就按剩下的时间再挂。
	 */
	#armIdle(session: Session): void {
		this.#clock.clearTimeout(session.idleTimer);
		session.idleTimer = undefined;
		if (this.#shuttingDown || !this.#isIdle(session)) return;
		const wait = Math.max(0, session.lastActive + IDLE_RECLAIM_MS - this.#clock.now());
		session.idleTimer = this.#clock.setTimeout(() => this.#idleDue(session), wait);
	}

	/** 回收的计时到了：还空闲、也确实有 {@link IDLE_RECLAIM_MS} 没收到命令才回收；有一轮在做或者来过命令的，不动或者按剩下的时间再挂。 */
	#idleDue(session: Session): void {
		session.idleTimer = undefined;
		if (this.#shuttingDown || !this.#isIdle(session)) return;
		if (this.#clock.now() - session.lastActive < IDLE_RECLAIM_MS) {
			this.#armIdle(session);
			return;
		}
		this.options.log(
			`会话 ${session.id}：${IDLE_RECLAIM_MS / 60_000} 分钟没有收到命令，回收 pi 进程（下一条命令从会话文件恢复）`,
		);
		this.#close(session);
	}

	#spawn(session: Session, startedFor: { workbench: string; workdir: string }): void {
		const paths = this.#paths(session, startedFor.workdir);
		// 两边路径相同：助手容器里建同一个工作区（空的，镜像里有 /work），skill 放进同一个位置。
		mkdirSync(startedFor.workdir, { recursive: true });
		mirrorSkillsLocally(this.options.skillsDir, startedFor.workdir);
		writeContextFile(paths.contextFile, startedFor.workbench, startedFor.workdir);
		const launch = prepareLaunch({
			sessionId: session.id,
			paths,
			dataDir: this.options.dataDir,
			modelsFile: this.options.modelsFile,
			model: this.options.model,
			piArgv: this.options.piArgv,
			hostEnv: this.options.hostEnv,
			tmpRoot: this.tmpRoot,
		});
		session.startedFor = startedFor;
		session.tmpDir = launch.tmpDir;
		// pi 原始事件的副本（打过码，排查用）：异步写，`turn_end` 不等它落盘（#684）。它不在协议里、没有谁据它做决定，
		// 等它会让每一轮的结局多一次磁盘往返、多一种失败；要读它的（测试、排查）等它写完再读。
		const raw = createWriteStream(join(session.dir, "events.jsonl"), { flags: "a", mode: 0o600 });
		raw.on("error", (error) =>
			this.options.log(`会话 ${session.id}：写 events.jsonl 失败：${describeError(error)}`),
		);
		const stderr = session.redactor.stream();
		const process = new PiProcess({
			argv: launch.argv,
			cwd: launch.cwd,
			env: launch.env,
			stderrPath: join(session.dir, "pi-stderr.log"),
			// pi 的标准错误也是日志：写下之前打码。
			filterStderr: { push: (text) => stderr.push(text), flush: () => stderr.flush() },
			onStderrError: (error) =>
				this.options.log(`会话 ${session.id}：写 pi-stderr.log 失败：${describeError(error)}`),
			killGraceMs: this.options.killGraceMs,
			clock: this.#clock,
			onRecord: (record, line) => {
				// 命令输出的每一次更新都是到这一刻为止的全部输出：不再整份存一遍（工具结束时的结果里有）。
				if (record?.type !== "tool_execution_update") {
					raw.write(`${session.redactor.redact(line)}\n`);
				}
				this.#onRecord(session, process, record);
			},
			onExit: (code, signal) => {
				raw.end();
				// 这次启动新建的设置目录、临时目录用完就删（不和别的进程、别的会话共用）。
				rmSync(launch.agentDir, { recursive: true, force: true });
				rmSync(launch.tmpDir, { recursive: true, force: true });
				this.#onExit(session, process, code, signal);
			},
		});
		session.process = process;
	}

	/** 这一轮收下、还没交给 pi 的插话按收到的顺序交出去（写 `steer`），各自的回应到了再看 `disposition`。 */
	#handOver(session: Session, turn: Turn): void {
		const process = session.process;
		if (!process || process.exited) return;
		for (const steer of turn.steers.takeHeld()) {
			void process
				.request({ type: "steer", message: steer.text })
				.then((response) => this.#onSteerResponse(session, turn, steer, response));
		}
	}

	/**
	 * pi 对 `steer` 的回应：`disposition` 是 `queued` 才算进了队列。`handled`（被扩展的输入处理器吃掉了，不进队列、不会有用户消息，
	 * rpcprobe 第 16 题）和别的（回应失败、没说进了队列）都当作没送到：先发它的 `steer_dropped`，再发不含它的 `steer_queue`。
	 */
	#onSteerResponse(
		session: Session,
		turn: Turn,
		steer: Steer,
		response: Record<string, unknown>,
	): void {
		// 进程没了（写不进去、已经退出）：这一轮按进程退出的那条路收尾，这句话在那里写「没有确认送到」。
		if (turn.ended || response.gone === true) return;
		const disposition = (response.data as { disposition?: unknown } | undefined)?.disposition;
		if (response.success === true && disposition === "queued") return;
		const dropped = turn.steers.drop(steer.messageId);
		if (!dropped) return;
		this.#emitDropped(
			session,
			turn,
			dropped,
			disposition === "handled" ? "被扩展处理了，没有送到模型" : "pi 没有收下，没有送到",
		);
		this.#emitQueue(session, turn);
	}

	#onRecord(
		session: Session,
		process: PiProcess,
		record: Record<string, unknown> | undefined,
	): void {
		// pi 此刻在做的一轮：有一轮在停止就是它（在等的那一轮还没交给 pi），否则是在做的那一轮。
		const turn = session.stopping ?? session.turn;
		if (!record || !turn || turn.ended || session.process !== process) return;
		if (record.type === "agent_settled") turn.settledByPi = true;
		const userMessage =
			record.type === "message_end" &&
			(record.message as { role?: unknown } | undefined)?.role === "user";
		if (turn.stop) {
			// 在停止：pi 还在吐的事件不外传；插话的记录照常更新（哪几句送到了，停下之后要用），`steer_queue` 不再发。
			if (userMessage) this.#delivered(session, turn);
			if (record.type === "agent_settled" && !turn.stop.killing) this.#finish(session, turn);
			return;
		}
		const { events, unknown, upstreamError, compactionError } = turn.translator.translate(record);
		if (unknown) this.options.log(`会话 ${session.id}：认不出的 pi 事件 ${unknown}`);
		if (upstreamError !== undefined) {
			// 上游的错误原文只进日志：事件里是助手服务自己的说法（#640）。
			this.options.log(
				`会话 ${session.id} 第 ${turn.number} 轮：上游模型出错：${this.#forLog(session, upstreamError)}`,
			);
		}
		if (compactionError !== undefined) {
			this.options.log(
				`会话 ${session.id} 第 ${turn.number} 轮：压缩上下文失败：${this.#forLog(session, compactionError)}`,
			);
		}
		for (const event of events) this.#emit(session, turn, event);
		if (userMessage && this.#delivered(session, turn)) this.#emitQueue(session, turn);
		const unreachable = workbenchUnreachable(record);
		if (unreachable !== undefined && !turn.probing) {
			// 工具结果里有「工作台连不上」：可能是扩展写的，也可能是命令自己打出来的、读到的文件路径里带的。只看文字定不下来，
			// 助手服务自己探一次这一轮的工作台：探不通才不等到上限、以失败结束这一轮；探得通就是普通的工具错误，照常往下走。
			turn.probing = true;
			const name = turn.workbenchName;
			const probe = this.options.connect(turn.address, turn.body.workbench.ticket);
			void probe.reachable().then((ok) => {
				// 探完就关：每探一次是一条新连接，留着它会空闲 15 分钟、其间一直 ping。
				probe.close();
				turn.probing = false;
				const settled = turn.settled;
				turn.settled = undefined;
				if (turn.ended || turn.stop) return;
				if (!ok) {
					// 原因用助手服务自己的说法：工具结果里那一行可能是命令自己的输出。
					this.#stop(session, turn, {
						outcome: "failed",
						// 写工作台的名字，不写它能力端口的内部地址（#640）。
						reason: `${WORKBENCH_UNREACHABLE}：${name}（工具报了连不上，助手服务又探了一次，还是连不上）`,
					});
				} else if (settled) {
					this.#settle(session, turn, settled);
				}
			});
		}
		if (record.type === "turn_start" && turn.translator.modelCalls > this.#limits.modelCalls) {
			this.#stop(session, turn, {
				outcome: "limit",
				reason: `这一轮调用模型到了 ${this.#limits.modelCalls} 次的上限`,
				limit: "model_calls",
			});
			return;
		}
		if (record.type === "agent_settled") {
			// 还在探工作台：等探完再定结局（探不通是「工作台连不上」，不是做完了）。
			if (turn.probing) {
				turn.settled = record;
				return;
			}
			this.#settle(session, turn, record);
		}
	}

	/**
	 * pi 出现了一条用户消息：这一轮的第一条是它自己的 `prompt`，之后的每一条按交出的顺序对上一句插话，算送到
	 * （协议「怎么认『送到』」，rpcprobe 第 15、17 题：一轮里别的用户消息只有插话，连发的两句各一条）。
	 */
	#delivered(session: Session, turn: Turn): boolean {
		if (!turn.promptSeen) {
			turn.promptSeen = true;
			// 模型见到了这一轮自己的话：记进对话记录（恢复不了时的摘要用；记的是用户原来的话，不含摘要）。按 pi 的事件流的先后记，
			// 在助手回答它之前；`prompt` 的回应和后面的事件可能在同一块数据里到，回应之后的那一步不一定先于它们执行。
			this.#record(session, turn.number, "user", turn.body.text);
			return false;
		}
		const delivered = turn.steers.deliverNext();
		if (delivered) {
			// 送到了：模型见到了这句话。
			this.#record(session, turn.number, "user", delivered.text);
			return true;
		}
		this.options.log(
			`会话 ${session.id} 第 ${turn.number} 轮：pi 出现了一条用户消息，但没有交出去还没送到的插话`,
		);
		return false;
	}

	/** pi 报告这一轮停下来了（`agent_settled`）：定结局。 */
	#settle(session: Session, turn: Turn, record: Record<string, unknown>): void {
		const t = turn.translator;
		if (record.aborted === true) {
			this.#end(session, turn, { outcome: "stopped", reason: "这一轮被中止了" });
		} else if (t.retriesExhausted !== undefined || t.lastModelError !== undefined) {
			const error = (t.retriesExhausted ?? t.lastModelError) as UpstreamError;
			// 原因不带「模型不可用」：页面按结局加这个前缀（和「出错」「中断」一样）。
			this.#end(session, turn, {
				outcome: "model_unavailable",
				reason: error.text,
				errorClass: error.errorClass,
			});
		} else {
			this.#end(session, turn, { outcome: "completed", reason: "这一轮做完了" });
		}
	}

	#onExit(
		session: Session,
		process: PiProcess,
		code: number | null,
		signal: NodeJS.Signals | null,
	): void {
		this.#closing.delete(process);
		session.closingOwn.delete(process);
		if (session.unverified === process) session.unverified = undefined;
		// 被关掉的进程（空闲、换了工作区）退出：和这个会话现在的一轮无关。
		if (session.process !== process) return;
		session.process = undefined;
		this.#clock.clearTimeout(session.idleTimer);
		session.idleTimer = undefined;
		if (session.stopping && !session.stopping.ended) {
			this.#finish(session, session.stopping);
			return;
		}
		const turn = session.turn;
		if (!turn || turn.ended) return;
		const how = signal ? `信号 ${signal}` : `退出码 ${code}`;
		this.options.log(`会话 ${session.id} 第 ${turn.number} 轮里 pi 进程退出了（${how}）`);
		this.#end(session, turn, {
			outcome: "interrupted",
			reason: `pi 进程在这一轮里退出了（${how}）`,
		});
	}

	/** 这一轮进入「在停止」（T0 是此刻）：在做的那一轮挪到 {@link Session.stopping}。 */
	#beginStop(session: Session, turn: Turn, ending: Ending): Stopping {
		const stop: Stopping = {
			ending,
			t0: this.#clock.now(),
			cleared: false,
			killing: false,
			timers: [],
			closeAfter: false,
		};
		turn.stop = stop;
		this.#clock.clearTimeout(turn.timer);
		if (session.turn === turn) {
			session.turn = undefined;
			session.stopping = turn;
		}
		return stop;
	}

	/**
	 * 停止一轮（协议「停止一轮」）：用户停止、到了上限、结束会话、探不通工作台走同一条路，计时都从 T0（此刻）起算。
	 * - 这一轮还没把 `prompt` 交给 pi（在起进程、准备 skill），或者 pi 已经报告过 `agent_settled`：不写什么，直接发结局，进程留着；
	 * - 否则接连写 `clear_queue` 和 `abort`（不等前一条的回应，先清队列：`abort` 之后留在队列里的插话还会被处理）；
	 *   T0 加 {@link ASSISTANT_ABORT_SETTLE_MS} 之内 pi 报告了 `agent_settled` 就发结局、进程留着，下一轮接着用（rpcprobe 第 11 题）；
	 *   没等到就结束进程（关 stdin、SIGTERM，宽限之后 SIGKILL），退出之后发结局；
	 * - 硬上限：T0 加 {@link ASSISTANT_STOP_WAIT_MS} 还没发结局（进程在 SIGKILL 之后也没退出）就照样发。
	 */
	#stop(session: Session, turn: Turn, ending: Ending): void {
		if (turn.ended || turn.stop) return;
		const stop = this.#beginStop(session, turn, ending);
		const process = session.process;
		if (!turn.prompted || turn.settledByPi || !process || process.exited) {
			this.#finish(session, turn);
			return;
		}
		void process.request({ type: "clear_queue" }).then((response) => {
			if (response.success !== true) return;
			stop.cleared = true;
			// 取回了 k 句：交出去、还没送到的前 k 句没有送到（pi 的队列先进先出），之后的用户消息从第 k+1 句开始对。
			const left = queued(response);
			const marked = turn.steers.clearFirst(left);
			if (marked !== left) {
				this.options.log(
					`会话 ${session.id} 第 ${turn.number} 轮：clear_queue 取回 ${left} 句，按记录交出去还没送到的只有 ${marked} 句`,
				);
			}
		});
		void process.request({ type: "abort" });
		stop.timers.push(
			this.#clock.setTimeout(() => this.#kill(session, turn), this.#settleMs),
			this.#clock.setTimeout(() => this.#finish(session, turn), this.#stopWaitMs),
		);
	}

	/** 等不到 `agent_settled`：结束 pi 进程（退出之后 {@link #onExit} 发结局）。 */
	#kill(session: Session, turn: Turn): void {
		if (turn.ended || !turn.stop) return;
		turn.stop.killing = true;
		const process = session.process;
		this.options.log(
			`会话 ${session.id} 第 ${turn.number} 轮：停止之后 ${this.#settleMs} 毫秒没有等到 pi 停下，结束 pi 进程`,
		);
		if (process && !process.exited) void process.terminate();
		else this.#finish(session, turn);
	}

	/**
	 * 在停止的一轮发结局（协议「停止一轮」第 4、5 步：没送到的插话各一条 `steer_dropped`，再 `turn_end`），然后：收到过 `end` 的
	 * 关闭进程；有一轮在等的开始它；进程在 SIGKILL 之后还没退出（硬上限到了）时，在等的那一轮以 `failed` 结束。
	 */
	#finish(session: Session, turn: Turn): void {
		const stop = turn.stop;
		if (turn.ended || !stop) return;
		for (const timer of stop.timers) this.#clock.clearTimeout(timer);
		const stuck = stop.killing && session.process !== undefined && !session.process.exited;
		if (stuck) {
			this.options.log(
				`会话 ${session.id} 第 ${turn.number} 轮：SIGKILL 之后 pi 进程还没有退出，到了 ${this.#stopWaitMs} 毫秒照样结束这一轮`,
			);
		}
		if (stuck && session.process) {
			// SIGKILL 之后还没退出的进程不再复用：挪到「正在关」里，算进上限；之后的一轮等它退出（#start）。
			const process = session.process;
			session.process = undefined;
			this.#closing.add(process);
			session.closingOwn.add(process);
			session.stuck = process;
			session.closing = process.wait().finally(() => {
				if (session.stuck === process) session.stuck = undefined;
			});
		}
		// 这一轮的 `turn_end` 发出（含提交的时间）之后才关进程、开始在等的那一轮。
		this.#end(session, turn, stop.ending, () => {
			if (stop.closeAfter && !stuck) this.#close(session);
			const next = session.turn;
			if (!next || next.ended) return;
			if (stuck) {
				this.#end(session, next, {
					outcome: "failed",
					reason: `上一轮（第 ${turn.number} 轮）的 pi 进程没有退出，所以这一轮没有开始`,
				});
				return;
			}
			void this.#start(session, next, true);
		});
	}

	/**
	 * 这一轮的结局定了：发没送到的插话的 `steer_dropped`，（做过事的一轮）提交工作区，发 `platform`（`commit`）事件，**然后**发
	 * `turn_end`、收尾、执行 `after`。提交是异步的：这时这一轮已经算结束（`ended`：不再收插话、不再看 pi 的事件），但 `turn_end`
	 * 还没发，会话仍是「在做」或「在停止」，直到它发出。没有东西要提交的（还没有把 `prompt` 交给 pi、助手服务在退出）同步收尾，
	 * 和以前一样。
	 */
	#end(session: Session, turn: Turn, end: Ending, after?: () => void): void {
		if (turn.ended) return;
		turn.ended = true;
		this.#clock.clearTimeout(turn.timer);
		for (const timer of turn.stop?.timers ?? []) this.#clock.clearTimeout(timer);
		turn.prepare?.abort();
		// 不变式：每句收下的插话在 `turn_end` 之前要么送到了，要么有它的 `steer_dropped`（协议「插话」）。
		// 交给了 pi、pi 停下或者清过队列之后还没送到的是确定没送到；进程没了、结局之前没等到的只能说没有确认送到。
		const sure = turn.settledByPi || turn.stop?.cleared === true;
		for (const steer of turn.steers.dropRest()) {
			const confirmed = steer.state === "held" || steer.state === "cleared" || sure;
			this.#emitDropped(session, turn, steer, confirmed ? "没有送到" : "没有确认送到");
		}
		if (!turn.prompted || this.#shuttingDown) {
			this.#conclude(session, turn, end, undefined, after);
			return;
		}
		// 这一轮就是因为工作台连不上而失败的（探过了）：不去提交，不多等；改动留给下一轮开始之前。
		if (end.outcome === "failed" && end.reason.startsWith(WORKBENCH_UNREACHABLE)) {
			this.#setClean(turn, false);
			this.#conclude(session, turn, end, undefined, after);
			return;
		}
		// 停止的期限快到了（控制面在那之后自己补结局、丢掉晚到的事件）：不提交，同步收尾，改动留给下一轮开始之前。
		const budget = this.#commitBudget(turn);
		if (budget < MIN_COMMIT_BUDGET_MS) {
			this.#setClean(turn, false);
			this.options.log(
				`会话 ${session.id} 第 ${turn.number} 轮：离停止的期限太近，这一轮的提交留给下一轮开始之前`,
			);
			this.#conclude(session, turn, end, undefined, after);
			return;
		}
		turn.concluding = this.#commitTurn(session, turn, budget).then((commit) =>
			this.#conclude(session, turn, end, commit, after),
		);
		// 收尾里出了意外（不该发生）：记下来，不让一个没人接的拒绝带走别的会话。
		turn.concluding.catch((error) =>
			this.options.log(
				`会话 ${session.id} 第 ${turn.number} 轮：收尾出错：${this.#forLog(session, error instanceof Error ? error.message : String(error))}`,
			),
		);
	}

	/**
	 * 发 `platform`（`commit`）事件（有的话）和 `turn_end`，收尾，执行 `after`。没有改动、工作区里有嵌套仓库时 `turn_end` 带上它们的路径
	 * （#786）。
	 */
	#conclude(
		session: Session,
		turn: Turn,
		end: Ending,
		commit: TurnCommit | undefined,
		after: (() => void) | undefined,
	): void {
		if (commit?.event) this.#emit(session, turn, commit.event);
		const nested = commit?.nested;
		const t = turn.translator;
		this.#emit(session, turn, {
			type: "turn_end",
			turn: turn.number,
			outcome: end.outcome,
			reason: end.reason,
			steps: t.steps,
			// 到了模型调用的上限时，第 41 次 `turn_start` 之后就结束了，那一次没有调出去。
			model_calls: end.limit === "model_calls" ? t.modelCalls - 1 : t.modelCalls,
			duration_ms: this.#clock.now() - turn.startedAt,
			usage: t.usage,
			...(end.limit && { limit_kind: end.limit }),
			...(end.errorClass && { error_class: end.errorClass }),
			...(nested && {
				nested_repos: nested.paths,
				...(nested.more && { nested_repos_more: true }),
			}),
		});
		turn.concluding = undefined;
		if (session.turn === turn) session.turn = undefined;
		if (session.stopping === turn) session.stopping = undefined;
		// 撞上记号直接结束的、在等就被结束的那一轮没用过配置和临时文件：别的一轮还在的话留给它。
		if (!session.turn && !session.stopping) {
			try {
				rmSync(this.#paths(session).turnConfig, { force: true });
			} catch (error) {
				this.options.log(`会话 ${session.id}：删这一轮的配置失败：${(error as Error).message}`);
			}
			// 这一轮命令的完整输出已经传到工作台上了：助手容器里的临时文件清掉（不占所有会话共用的磁盘）。
			if (session.tmpDir) emptyDir(session.tmpDir);
		}
		this.#touch(session);
		this.#armIdle(session);
		after?.();
	}

	/** 提交说明开头的那一段：「<会话标题>（会话 <ID 前 8 位>）」。 */
	#label(session: Session, turn: Turn): string {
		const title = turn.body.session.title.replace(/[\r\n\0]+/g, " ").trim();
		return `${title}（会话 ${session.id.slice(0, 8)}）`;
	}

	/** 提交的作者：这个会话的发起人（昵称）。 */
	#author(turn: Turn): { name: string; email: string } {
		return { name: turn.body.session.created_by, email: PLATFORM_IDENTITY.email };
	}

	/**
	 * 一轮开始、交给 pi 之前整理工作区：不是 git 仓库就初始化（初次提交，不发事件）；是仓库、而且这个工作区不是干净的（{@link SessionManager.#clean}
	 * 不是 true：刚开始、被打断、助手服务重启过、提交出了错，包括同一个工作区上别的会话留下的）就先把留下的改动单独提交，发 `platform` 事件：
	 * 第 1 轮是「会话开始之前工作区里留下的改动」（`turn` 是 1），之后是「第 N-1 轮被打断时留下的改动」（`turn` 是被打断的那一轮，
	 * 事件在这一轮的事件流里发出）。这些改动按平台上次记下的提交算，没记过的退回和 `HEAD` 比（差异开头有说明）。
	 * 出了错只记日志，这一轮照常开始。这一轮被停止、结束时放弃。
	 */
	async #prepareWorkspace(session: Session, turn: Turn): Promise<void> {
		const { name, address, workdir, ticket } = turn.body.workbench;
		const controller = new AbortController();
		turn.prepare = controller;
		const timer = this.#clock.setTimeout(() => controller.abort(), this.#prepareBudgetMs);
		const agent = this.options.connect(address, ticket, (line) =>
			this.options.log(`会话 ${session.id} 第 ${turn.number} 轮：${this.#forLog(session, line)}`),
		);
		try {
			if (!(await agent.reachable(controller.signal))) {
				throw new WorkbenchError(`${WORKBENCH_UNREACHABLE}：${name}`);
			}
			const created = await ensureRepository(agent, workdir, { signal: controller.signal });
			if (created.created) {
				this.#remember(session, address, workdir, created.recorded);
				this.#setClean(turn, true);
				return;
			}
			if (this.#isClean(turn)) return;
			const first = turn.number === 1;
			const outcome = await commitChanges(agent, workdir, {
				message: `${this.#label(session, turn)}${first ? "会话开始之前工作区里留下的改动" : `第 ${turn.number - 1} 轮被打断时留下的改动`}`,
				author: this.#author(turn),
				signal: controller.signal,
				diffExtraBytes: session.redactor.longestBytes,
				recorded: this.#recorded.get(address, workdir),
			});
			this.#remember(session, address, workdir, outcome.recorded);
			this.#logIndex(session, turn, outcome.indexError);
			this.#setClean(turn, true);
			if (outcome.result && !turn.ended) {
				this.#emit(
					session,
					turn,
					commitEventBody(first ? 1 : turn.number - 1, outcome.result, session.redactor),
				);
			}
		} catch (error) {
			this.options.log(
				`会话 ${session.id} 第 ${turn.number} 轮：开始前整理工作区（工作台 ${name}）${controller.signal.aborted ? "被放弃了" : "失败"}：${this.#forLog(session, error instanceof Error ? error.message : String(error))}`,
			);
		} finally {
			this.#clock.clearTimeout(timer);
			agent.close();
			turn.prepare = undefined;
		}
	}

	#workspaceKey(turn: Turn): string {
		const { address, workdir } = turn.body.workbench;
		return `${address}\0${workdir}`;
	}

	#isClean(turn: Turn): boolean {
		return this.#clean.get(this.#workspaceKey(turn)) === true;
	}

	#setClean(turn: Turn, clean: boolean): void {
		this.#clean.set(this.#workspaceKey(turn), clean);
	}

	/** 提交成功之后把临时索引换到真的索引的位置没做成：提交已经做成了，只记日志（模型那边的索引是旧的）。 */
	#logIndex(session: Session, turn: Turn, error: string | undefined): void {
		if (error === undefined) return;
		this.options.log(
			`会话 ${session.id} 第 ${turn.number} 轮：提交已经做成，但把索引换到真的位置没做成（工作台上的 git status 会是旧的）：${this.#forLog(session, error)}`,
		);
	}

	/** 记下平台这一刻在这个工作区的提交（下一轮的基准）。写不了（数据目录满了）只记日志：下一轮退回和 `HEAD` 比。 */
	#remember(session: Session, address: string, workdir: string, commit: string | undefined): void {
		if (!commit) return;
		try {
			this.#recorded.set(address, workdir, commit);
		} catch (error) {
			this.options.log(
				`会话 ${session.id}：记不下工作区上次提交的提交号：${this.#forLog(session, error instanceof Error ? error.message : String(error))}`,
			);
		}
	}

	/** 这一轮的提交最多还能用多久（毫秒）：停止一轮时不能超过停止的期限。 */
	#commitBudget(turn: Turn): number {
		if (!turn.stop) return this.#commitBudgetMs;
		const left = turn.stop.t0 + this.#stopWaitMs - this.#clock.now() - COMMIT_STOP_MARGIN_MS;
		return Math.min(this.#commitBudgetMs, left);
	}

	/**
	 * 这一轮已经结束、提交还在进行时收到停止（用户停止、结束会话）：停止的期限（协议「停止一轮」，从现在起算）之后控制面自己补结局、
	 * 丢掉晚到的事件，所以提交的期限缩到「现在加 {@link ASSISTANT_STOP_WAIT_MS} 减余量」（已经更早就不动）；
	 * 剩下的时间不够（不到 {@link MIN_COMMIT_BUDGET_MS}）就放弃，留给下一轮开始之前。
	 */
	#shortenCommit(turn: Turn): void {
		const commit = turn.commit;
		// 在停止的一轮提交的期限本来就是从停止的那一刻算的（#commitBudget）。
		if (!commit || turn.stop) return;
		const now = this.#clock.now();
		const deadline = now + this.#stopWaitMs - COMMIT_STOP_MARGIN_MS;
		if (deadline >= commit.deadline) return;
		this.#clock.clearTimeout(commit.timer);
		commit.deadline = deadline;
		if (deadline - now < MIN_COMMIT_BUDGET_MS) {
			commit.timer = undefined;
			commit.controller.abort();
			return;
		}
		commit.timer = this.#clock.setTimeout(() => commit.controller.abort(), deadline - now);
	}

	/**
	 * 一轮结束时提交工作区，返回要发的 `platform`（`commit`）事件（没有改动、提交不成时没有），和没有改动时工作区里的嵌套仓库（#786）。
	 * **不抛错**：连不上工作台、git 出错、到了期限都只记日志，这一轮照常结束，改动留给下一轮开始前提交。
	 */
	async #commitTurn(session: Session, turn: Turn, budget: number): Promise<TurnCommit | undefined> {
		const { name, address, workdir, ticket } = turn.body.workbench;
		const controller = new AbortController();
		const run: CommitRun = {
			controller,
			deadline: this.#clock.now() + budget,
			timer: this.#clock.setTimeout(() => controller.abort(), budget),
		};
		turn.commit = run;
		const agent = this.options.connect(address, ticket, (line) =>
			this.options.log(`会话 ${session.id} 第 ${turn.number} 轮：${this.#forLog(session, line)}`),
		);
		try {
			// 工作台不回话时不等整个期限：先问一声（几秒内没有回应就放弃）。问也在期限里：期限先到就不再等。
			if (!(await agent.reachable(controller.signal))) {
				throw new WorkbenchError(`${WORKBENCH_UNREACHABLE}：${name}`);
			}
			const outcome = await commitChanges(agent, workdir, {
				message: `${this.#label(session, turn)}第 ${turn.number} 轮`,
				author: this.#author(turn),
				signal: controller.signal,
				diffExtraBytes: session.redactor.longestBytes,
				recorded: this.#recorded.get(address, workdir),
			});
			this.#remember(session, address, workdir, outcome.recorded);
			this.#logIndex(session, turn, outcome.indexError);
			this.#setClean(turn, true);
			return {
				...(outcome.result && {
					event: commitEventBody(turn.number, outcome.result, session.redactor),
				}),
				...(outcome.nested && { nested: outcome.nested }),
			};
		} catch (error) {
			this.#setClean(turn, false);
			this.options.log(
				`会话 ${session.id} 第 ${turn.number} 轮：提交工作区（工作台 ${name}）${controller.signal.aborted ? "被放弃了" : "失败"}：${this.#forLog(session, error instanceof Error ? error.message : String(error))}`,
			);
			return undefined;
		} finally {
			this.#clock.clearTimeout(run.timer);
			agent.close();
			turn.commit = undefined;
		}
	}

	#emit(session: Session, turn: Turn, event: AssistantEvent): void {
		// 先打码，再把 NUL 和不成对的代理字符换掉（控制面的数据库存不进去，存不进去这条事件就丢了）。
		const out = storable(session.redactor.redactValue(event));
		this.options.bus.emit(session.id, turn.number, out);
		// 助手的整条消息也记进对话记录（发出去的就是打过码的那份）。
		if (out.type === "assistant_message") this.#record(session, turn.number, "assistant", out.text);
	}

	/** 还没送到的插话的完整列表（每次变化发一条）；决定结束这一轮之后不再发。 */
	#emitQueue(session: Session, turn: Turn): void {
		if (turn.stop || turn.ended) return;
		this.#emit(session, turn, { type: "steer_queue", messages: turn.steers.pending() });
	}

	#emitDropped(session: Session, turn: Turn, steer: Steer, why: string): void {
		this.#emit(session, turn, {
			type: "notice",
			kind: "steer_dropped",
			message: `插话「${quote(steer.text)}」${why}`,
			message_id: steer.messageId,
		});
	}

	/** 关掉最久没用的空闲 pi 进程（没有在做、在停止的一轮，关 stdin 安全）；关了一个返回 true。 */
	#evictIdle(): boolean {
		const idle = [...this.#sessions.values()]
			.filter((s) => s.process && !s.process.exited && !s.turn && !s.stopping)
			.sort((a, b) => a.lastActive - b.lastActive)[0];
		if (!idle?.process) return false;
		this.#close(idle);
		return true;
	}

	/**
	 * 关掉这个会话的 pi 进程：**只用于空闲的进程**（关 stdin，#539 第 8 题；宽限之后 SIGTERM，再宽限之后 SIGKILL）；它不再是
	 * 这个会话的进程，退出之前算进上限。闲置回收、到了上限关最久没用的空闲进程、换工作区、结束会话都走这一条。
	 */
	#close(session: Session): void {
		this.#clock.clearTimeout(session.idleTimer);
		session.idleTimer = undefined;
		const process = session.process;
		if (!process || process.exited) return;
		session.process = undefined;
		if (session.unverified === process) session.unverified = undefined;
		this.#closing.add(process);
		session.closingOwn.add(process);
		const closed = process.close(this.options.killGraceMs ?? KILL_GRACE_MS);
		session.closing = closed.finally(() => {
			if (session.closing === closed) session.closing = undefined;
		});
	}
}

/** `clear_queue` 的回应里取回了几句（插话和 follow-up）。 */
function queued(response: Record<string, unknown>): number {
	const data = response.data as { steering?: unknown[]; followUp?: unknown[] } | undefined;
	return (data?.steering?.length ?? 0) + (data?.followUp?.length ?? 0);
}

/** 工具结果说工作台连不上（扩展的 `UnreachableError`、`DeadlineError`）时返回那句话；否则 undefined。 */
function workbenchUnreachable(record: Record<string, unknown>): string | undefined {
	if (record.type !== "tool_execution_end" || record.isError !== true) return undefined;
	const content = (record.result as { content?: unknown } | undefined)?.content;
	const text = Array.isArray(content)
		? content
				.map((c) =>
					c && typeof c === "object" ? String((c as { text?: unknown }).text ?? "") : "",
				)
				.join("")
		: "";
	const at = text.indexOf(WORKBENCH_UNREACHABLE);
	return at === -1 ? undefined : text.slice(at).split("\n")[0];
}

/** 清空一个目录（目录本身留着）。 */
function emptyDir(dir: string): void {
	try {
		for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
	} catch {
		// 目录已经没了（进程退出时删掉了）。
	}
}

/**
 * 事件里的字符串换成控制面存得进去的：NUL（U+0000）换成「␀」，不成对的代理字符换成 U+FFFD。
 * PostgreSQL 的 jsonb 不收 `\u0000`，也不收不成对的代理字符。
 */
export function storable<T>(value: T): T {
	if (typeof value === "string") {
		return value
			.replaceAll(String.fromCharCode(0), "␀")
			.replace(
				/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g,
				"\ufffd",
			) as T;
	}
	if (Array.isArray(value)) return value.map((item) => storable(item)) as T;
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, storable(v)])) as T;
	}
	return value;
}
