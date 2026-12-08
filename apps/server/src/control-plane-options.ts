// 控制面的启动选项（startControlPlane，control-plane.ts）：main.ts 把环境变量换成它们交进来（config/env-settings.ts）。

import type { FastifyServerOptions } from "fastify";
import type { AgentBinaryFiles } from "./agent-binaries/agent-binaries.js";
import type { InstallStatusTimers } from "./agents/install-status-writer.js";
import type { InitialAdmin } from "./auth/bootstrap.js";
import type { LoginThrottleOptions } from "./auth/login-throttle.js";
import type { ScryptParams } from "./auth/password.js";
import type { PasswordGateOptions } from "./auth/password-gate.js";
import type { Clock } from "./clock.js";
import type { EngineWaits } from "./db/engine-waits.js";
import type { DispatchHooks } from "./engine/dispatch-hooks.js";
import type { FeishuClientOptions } from "./feishu/feishu-client.js";
import type { HandshakeTimers } from "./gateway/agent-gateway.js";
import type { AuthSlots } from "./gateway/auth-slots.js";
import type { ConnectionBudget } from "./gateway/connection-budget.js";
import type { SizeHooks } from "./orchestrations/document-size.js";
import type { SessionRow } from "./sessions/session-store.js";
import type { WorkbenchProbe } from "./sessions/workbench-exposure.js";

interface ListenOptions {
	host?: string;
	/** 0 表示随机端口。 */
	port?: number;
}

export interface ControlPlaneOptions extends FeishuClientOptions {
	databaseUrl: string;
	/** 数据目录：节点包文件等存放在这里。 */
	dataDir: string;
	clock?: Clock;
	http?: ListenOptions;
	grpc?: ListenOptions;
	/** Agent 网关收一条消息最多多少字节（默认 `AGENT_MESSAGE_MAX_BYTES`，80 MiB）：测试用小的上限试超限。 */
	agentMessageMaxBytes?: number;
	/** Agent 网关握手的时限（毫秒，默认 10 秒，#724）：测试里用短的试超时。 */
	agentHandshakeTimeoutMs?: number;
	/** 握手时限的计时器（#724）：测试里换成手动触发的，不靠真实的等待。 */
	agentHandshakeTimers?: HandshakeTimers;
	installStatusTimers?: InstallStatusTimers;
	agentAuthSlots?: AuthSlots;
	agentConnectionBudget?: ConnectionBudget;
	/** 认证通过之前每一条消息最多多少字节（默认 1 MiB，#724）：测试里用小的试超限。 */
	agentHandshakeMaxBytes?: number;
	/** Welcome 的大小上限；测试里换成很小的值。 */
	welcomeMaxBytes?: number;
	/** 派发的注入口（测试用，默认不设）：各项上限、检查和编码的替换、探针（engine/dispatch-hooks.ts）。 */
	dispatchHooks?: DispatchHooks;
	scenarioSizeHooks?: SizeHooks;
	/** 引擎和 Agent 登记里数据库调用的几项参数（测试用，默认不设）。 */
	engineWaits?: Partial<EngineWaits>;
	/** Agent 网关同时开着的连接数上限（默认 4096，#724）。 */
	agentMaxConnections?: number;
	/** 同一个来源上同时没完成握手的连接数上限（默认 128，#724；环境变量 SFLY_AGENT_MAX_PREHANDSHAKE_PER_SOURCE）。 */
	agentMaxPrehandshakePerSource?: number;
	/** 所有来源合计同时没完成握手的连接数上限（默认 1024；环境变量 SFLY_AGENT_MAX_PREHANDSHAKE；不小于每来源上限的 8 倍，启动时检查）。 */
	agentMaxPrehandshake?: number;
	/**
	 * 打开 Fastify 的日志和控制面自己的控制台输出；给 `{ stream }` 时 Fastify 的日志写进这个流（测试用它检查日志里
	 * 没有哈希、令牌这类不该出现的内容），控制台输出照常。
	 */
	logger?: boolean | { stream: NodeJS.WritableStream };
	/** Agent 共享注册令牌；未设置（或为空串）时不校验。 */
	agentToken?: string;
	/**
	 * HTTP API 对 Agent 可见的地址（Agent 从这里下载节点包），例如 `http://sfly.internal:8080`。
	 * 默认取实际监听地址；监听在 0.0.0.0 / :: 时用本机主机名。
	 */
	publicHttpUrl?: string;
	/**
	 * Agent 网关对 Agent 可见的地址（install.sh 写进 agent.env），例如 `http://sfly.internal:50051`。
	 * 默认取 HTTP 对外地址的主机名加 Agent 网关的端口。
	 */
	publicGrpcUrl?: string;
	/**
	 * 周期扫描（任务租约过期、排队超时）的间隔，默认 250 毫秒；
	 * 测试里调小，配合手动时钟推进。
	 */
	sweepIntervalMs?: number;
	/** 单个任务日志的上限（字节），默认 200 MB；超出部分截断（#18）。 */
	logLimitBytes?: number;
	/** 按运行合并读取日志时一次请求最多扫描的字节数，所有任务分摊，默认 8 MB（#223）；测试里调小。 */
	logScanBytes?: number;
	/** 单个任务指标数据的上限（字节，按每点 28 字节折算成点数），默认 50 MB；超出后截断（#29）。 */
	metricLimitBytes?: number;
	/** 运行节点输入总量的上限（字节）。 */
	runInputLimitBytes?: number;
	/** 运行节点结果记账的上限。 */
	runOutputLimitBytes?: number;
	/** 指标写入的扫描间隔，默认 1 秒；当前段攒了多久（约 10 秒）才写只按注入的时钟判断（#29）。 */
	metricFlushIntervalMs?: number;
	/** 单个任务产物的总大小上限（字节），默认 1 GB（#18）。 */
	artifactLimitBytes?: number;
	/** 产物上传的空闲时限（毫秒），默认 60 秒（#588）：不是部署者的配置，只有测试和嵌入时给。 */
	artifactUploadIdleMs?: number;
	/** 日志和产物的保留天数，默认 30 天；运行结束超过这么久后清理（#18）。 */
	retentionDays?: number;
	/** 读日志的请求认出文件有问题后，最多等多久看保留期清理有没有在删（毫秒），默认 3 秒（#734）：不是部署者的配置，只有测试和嵌入时给。 */
	purgeWaitMs?: number;
	/** 指标的保留天数，默认 30 天，与日志和产物分开配置；整天超过保留期的分区被删除（#32）。 */
	metricRetentionDays?: number;
	/** 保留期清理（含指标分区维护）的扫描间隔，默认 1 分钟；是否到期只按注入的时钟判断。 */
	retentionSweepIntervalMs?: number;
	/** 历史运行后台迁移（#503，`secrets/history-runs.ts`）的扫描间隔，默认 1 分钟。 */
	historyRunsSweepIntervalMs?: number;
	/** 飞书发送队列的周期扫描间隔（#229，兜底：消息入队时已经立即唤醒投递），默认 1 秒。 */
	feishuSweepIntervalMs?: number;
	/** 后台定期任务的最短间隔（毫秒，SFLY_BACKGROUND_MIN_INTERVAL_SECONDS，#961）：比它短的按它，没给时各按各的默认。 */
	backgroundMinIntervalMs?: number;
	/** SSE 心跳的间隔，默认 15 秒；每次心跳带上控制面时间。 */
	sseHeartbeatMs?: number;
	/** 运行中任务的租约（毫秒），默认 30 秒；Agent 按它的三分之一发送心跳（#15）。 */
	leaseMs?: number;
	/** SDK 运行时 wheel 所在目录（src/sdk/sdk-wheels.ts）；不设置时不提供 SDK 下载。 */
	sdkWheelDir?: string;
	/** API 客户端安装包所在目录（src/downloads/client-tarballs.ts）；不设置或目录不存在时不提供下载。 */
	clientPackageDir?: string;
	/**
	 * PyPI 镜像（简单索引地址，例如 `https://mirrors.ustc.edu.cn/pypi/simple`），在 Welcome 里下发给 Agent 安装节点包依赖（ADR 0012）。
	 * 没有默认值：不设置时 Agent 用 uv 自己的配置。
	 */
	pypiMirror?: string;
	/**
	 * GitHub Release 镜像（例如 `https://mirrors.ustc.edu.cn/github-release`），在 Welcome 里下发给 Agent 安装 uv、下载 Python（ADR 0012）。
	 * 没有默认值：不设置时 Agent 用 uv 的官方来源。
	 */
	githubReleaseMirror?: string;
	/** 提供下载的 Agent 二进制（架构 → 文件，src/agent-binaries/agent-binaries.ts）；不设置时没有 Agent 下载。 */
	agentBinaries?: AgentBinaryFiles;
	/** install.sh 模板；默认取源码中的 src/agent-binaries/install.sh，打包后的控制面需要指定。 */
	installScriptFile?: string;
	/** 用户文档目录（仓库的 docs/guide，src/docs/user-docs.ts）；不设置时没有文档。 */
	docsDir?: string;
	/** 控制面版本号，默认取 package.json；测试里固定，让文档等输出与发版无关。 */
	version?: string;
	/**
	 * 最低支持的 Agent 版本（#436），默认 `MIN_AGENT_VERSION`（上一个 Release）。只给固定了版本号的测试用（截图里 Agent 的版本
	 * 不随发版变），部署没有对应的环境变量。
	 */
	minAgentVersion?: string;
	/** 前端构建产物目录（apps/web 的 vite build 输出）；不设置时只提供 API，不提供页面。 */
	webDir?: string;
	/**
	 * 允许跨域调用 API 的来源名单（形如 `https://dash.example.com`，src/http/cors.ts 的 parseCorsOrigins 解析环境变量
	 * `SFLY_CORS_ORIGINS` 得到）；不设置时允许所有来源（ADR 0022）。
	 */
	corsOrigins?: readonly string[];
	/** 数据库迁移目录；默认取源码中的 apps/server/drizzle，打包后的控制面需要指定。 */
	migrationsDir?: string;
	/**
	 * 借出去的数据库连接（事务里）出错时调用（#563，docs/ARCHITECTURE.md §6.10）：`main.ts` 给的是有序退出进程。
	 * 这样的连接上的错误以前是没人接的 `error` 事件、进程当场退出；之后的状态不可信（任务结果没写进去、提交之后的派发没人补），
	 * 靠重启恢复。调用之前连接池已经结束：之后新的拿连接的请求立刻以错误结束，不再碰数据库（已经借出去的连接不受影响，有序关闭等它们做完）。不给：只记日志（测试里的控制面）。
	 */
	onFatalDatabaseError?: (error: Error) => void;
	/**
	 * 助手服务的地址（`SFLY_ASSISTANT_URL`，ADR 0027）。助手默认关闭：地址和共享密钥（`assistantSecret`）都配好了才开，
	 * 没配时会话的写接口返回 503 `assistant_not_configured`，读接口照常。
	 */
	assistantUrl?: string;
	/** 和助手服务共用的密钥（`SFLY_ASSISTANT_SECRET`）：短于 32 个字符当作没有配置，原因写进日志和就绪状态。 */
	assistantSecret?: string;
	/** 兜底收拾「一直在做」的会话的扫描间隔，默认 1 分钟；是否过期只按注入的时钟判断。 */
	sessionSweepIntervalMs?: number;
	/** 多久看一次哪些工作台该探测项目外 Agent 的能力端口（#498，默认 30 秒；到期才探，见 `WorkbenchExposure`）：测试改短。 */
	exposureSweepIntervalMs?: number;
	/** 多久重新读一次能力端口票据的钥匙（#504），默认 REFRESH_MS；测试里调小。 */
	peerKeySweepIntervalMs?: number;
	/**
	 * 每台工作台的探测服务在哪（`SFLY_FIREWALL_PROBES`，#498）：「项目/工作台的 Agent 名=主机:端口」，见 `probe-config.ts`。
	 * 说的是部署者的出网名单容器在哪，不是哪台 Agent 是工作台（那个只在库里）。
	 */
	workbenchProbes?: string;
	/** 怎么探测（#498）：默认请配置的探测服务（`httpProbe`）；测试换成假的。 */
	workbenchProbe?: WorkbenchProbe;
	/**
	 * 会话结束之后调用（#544 留好的接口）：抛的错只进日志，不影响结束。会话令牌的吊销不在这里：它在会话结束的事务里
	 * （`SessionStore.end`，#547），不靠一个事后的回调。主要给测试用。
	 */
	onSessionEnded?: (session: SessionRow) => Promise<void>;
	/**
	 * 停止会话时，从发出中止的那一刻起最多等多久助手服务把这一轮的结局带回来（毫秒），默认 `STOP_GRACE_MS`（协议里的
	 * `ASSISTANT_STOP_WAIT_MS`，23 秒：等 `agent_settled` 10 秒、结束进程的宽限 10 秒、加 3 秒余量，不能短于它）；超过由控制面
	 * 结束这一轮（并为没有确认送到的插话补 `steer_dropped`）。测试里调小。
	 */
	sessionStopGraceMs?: number;
	/** 发给助手服务的命令（不含事件流和 `/health`）最多等多久（毫秒），默认 10 秒；测试里调小。 */
	assistantCommandTimeoutMs?: number;
	/** 事件连接多久没有收到任何字节（心跳也没有）就当它死了、断开重连（毫秒），默认 45 秒（3 个心跳间隔）；测试里调小。 */
	assistantEventsIdleMs?: number;
	/** 助手服务的事件连接断了之后重连的等待（毫秒）：第一次等 `min`，之后每次翻倍到 `max`；测试里调小。 */
	assistantReconnectMs?: { min: number; max: number };
	/**
	 * 初始管理员（环境变量 `SFLY_ADMIN_LOGIN`、`SFLY_ADMIN_PASSWORD`，src/auth/bootstrap.ts 的 parseInitialAdmin）：
	 * 只在没有任何用户时生效；不给时没有任何用户就生成一次性的初始化码（打印在日志里，写进数据目录的 setup-code 文件）。
	 */
	initialAdmin?: InitialAdmin;
	/** 登录的空闲期限（毫秒），默认 12 小时（环境变量 `SFLY_LOGIN_IDLE_HOURS`）。 */
	loginIdleMs?: number;
	/** 密码哈希的 scrypt 参数，默认 N=2^16、r=8、p=2；测试里调小。 */
	scrypt?: ScryptParams;
	/**
	 * 除了公开地址（`publicHttpUrl`）以外还算同源的来源，登录 Cookie 的跨站检查用（src/auth/cross-site.ts）：
	 * 开发时 vite 开发服务器的地址（`http://localhost:3000`）。生产里不用设置。
	 */
	sameOrigins?: readonly string[];
	/** 信任反向代理的 `X-Forwarded-For`（环境变量 `SFLY_TRUST_PROXY`）；默认不信任，见 {@link HttpApiDeps.trustProxy}。 */
	trustProxy?: FastifyServerOptions["trustProxy"];
	/** 算「假哈希」的函数（登录名不存在时拿它验证一次，对齐耗时）：默认按 `scrypt` 参数算；测试里换成数着次数的。 */
	dummyHash?: (password: string) => Promise<string>;
	/** 登录限速的参数（src/auth/login-throttle.ts），默认见那里；测试里调。 */
	loginThrottle?: LoginThrottleOptions;
	/** 密码验证的并发上限（src/auth/password-gate.ts），默认见那里；测试里调。 */
	passwordGate?: PasswordGateOptions;
	/** 打开着的事件流多久重新检查一次它的凭据（毫秒，src/http/api.ts），默认 30 秒；测试里调小。 */
	streamRecheckMs?: number;
	/** 请求里的写事务等别的写多久（毫秒，src/db/write-waits.ts）；测试里调小。 */
	sessionWriteLockTimeoutMs?: number;
}
