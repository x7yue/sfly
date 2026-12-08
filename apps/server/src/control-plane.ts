import { mkdir } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import packageJson from "../package.json" with { type: "json" };
import { TaskActions } from "./actions/task-actions.js";
import { AgentBinaries, agentBinaryUrl } from "./agent-binaries/agent-binaries.js";
import { loadInstallScript } from "./agent-binaries/install-script.js";
import { AgentAuthenticator } from "./agents/agent-auth.js";
import { AgentCredentialService } from "./agents/agent-credentials.js";
import { createAgentEnvironment } from "./agents/agent-environment.js";
import { AgentHub } from "./agents/agent-hub.js";
import { PeerTickets } from "./agents/peer-tickets.js";
import { createPeerWelcome, peerKeyPublisher } from "./agents/peer-welcome.js";
import { registerSharedAgentToken } from "./agents/shared-agent-token.js";
import {
	ArtifactStore,
	artifactBaseUrl,
	DEFAULT_ARTIFACT_LIMIT_BYTES,
} from "./artifacts/artifact-store.js";
import type { ApprovalGrant } from "./auth/access-guard.js";
import { AccountService } from "./auth/accounts.js";
import { bootstrapFirstAdmin } from "./auth/bootstrap.js";
import { LoginThrottle } from "./auth/login-throttle.js";
import { PasswordGate } from "./auth/password-gate.js";
import { RevocationBus } from "./auth/revocations.js";
import { SetupCode } from "./auth/setup-code.js";
import { TokenService } from "./auth/tokens.js";
import { BACKGROUND_INTERVALS_MS, backgroundInterval } from "./background-intervals.js";
import { systemClock } from "./clock.js";
import { EnvSettingsError, numericOptionProblems } from "./config/env-settings.js";
import { addressOptionProblems, gatewayUrlFrom } from "./config/url-setting.js";
import type { ControlPlaneOptions } from "./control-plane-options.js";
import { openDatabase } from "./db/database.js";
import { configureEngineWaits } from "./db/engine-waits.js";
import { OrphanReaper, reaperConnection } from "./db/orphan-reaper.js";
import { configureWriteLockTimeout } from "./db/write-waits.js";
import { loadUserDocs } from "./docs/user-docs.js";
import { loadClientTarballs } from "./downloads/client-tarballs.js";
import { createAssignContent } from "./engine/assign-content.js";
import { Engine } from "./engine/engine.js";
import { limitOutputs } from "./engine/output-limit.js";
import { Releases } from "./engine/released.js";
import { WriteMasking } from "./engine/write-masking.js";
import { FEISHU_SHUTDOWN_GRACE_MS } from "./feishu/delivery-policy.js";
import { EngineNotifications } from "./feishu/engine-notifications.js";
import { FeishuBots } from "./feishu/feishu-bots.js";
import { FeishuClient } from "./feishu/feishu-client.js";
import { FeishuDelivery } from "./feishu/feishu-delivery.js";
import { TaskNotifications } from "./feishu/task-notifications.js";
import { sealWebhookUrls } from "./feishu/webhook-vault.js";
import { startAgentGateway } from "./gateway/agent-gateway.js";
import { AuthSlots } from "./gateway/auth-slots.js";
import { connectionRefusalLog } from "./gateway/refusal-summary.js";
import { safeErrorCode } from "./gateway/safe-error-code.js";
import { keepaliveLog } from "./gateway/session-keepalive.js";
import { SourceLogLimit } from "./gateway/source-log-limit.js";
import { buildHttpApi } from "./http/api.js";
import { loadWebApp } from "./http/web-app.js";
import { TaskLogs } from "./logs/task-logs.js";
import { MetricQueries } from "./metrics/metric-queries.js";
import { MetricRetention } from "./metrics/metric-retention.js";
import { TaskMetrics } from "./metrics/task-metrics.js";
import { OrchestrationStore } from "./orchestrations/orchestration-store.js";
import { reservedParamVersions } from "./orchestrations/reserved-param-names.js";
import { describeArchiveMove, moveArchivesToProjectLayout } from "./packages/archive-layout.js";
import { createPackageRepository } from "./packages/package-repository.js";
import { SessionBuildReclaim } from "./packages/session-builds.js";
import { createStdIndex } from "./packages/std-index.js";
import { PendingArchives } from "./pending-operations/archives.js";
import { PresetStore } from "./presets/preset-store.js";
import { ProjectMembership } from "./projects/project-members.js";
import { ProjectWorkbench } from "./projects/project-workbench.js";
import { type Mirrors, publicMirrors } from "./public-config.js";
import { Retention } from "./retention/retention.js";
import { createParamsCheck, createPreflight } from "./runs/preflight.js";
import { runPagePath } from "./runs/run-page.js";
import { createTriggerAdmission } from "./runs/trigger-admission.js";
import { loadSdkWheels, sdkWheelUrl } from "./sdk/sdk-wheels.js";
import { HistoryRuns } from "./secrets/history-runs.js";
import { movePresetSecrets } from "./secrets/preset-secret-move.js";
import { ProjectSecrets } from "./secrets/project-secrets.js";
import { RunSecrets } from "./secrets/run-secrets.js";
import { RunVaults } from "./secrets/run-vault.js";
import { openVaultKey } from "./secrets/vault-key.js";
import { moveVersionSecrets } from "./secrets/version-secret-move.js";
import { AssistantClient } from "./sessions/assistant-client.js";
import { assistantSetup } from "./sessions/assistant-config.js";
import { AssistantConnection } from "./sessions/assistant-connection.js";
import { AssistantReadiness } from "./sessions/assistant-readiness.js";
import { probeConfig } from "./sessions/probe-config.js";
import { SessionService } from "./sessions/session-service.js";
import { SessionStore } from "./sessions/session-store.js";
import { httpProbe, WorkbenchExposure } from "./sessions/workbench-exposure.js";
import { listening } from "./util/listen-error.js";
import { Mutex } from "./util/mutex.js";
import { printError, printInfo, printWarning } from "./util/output.js";
import { periodic } from "./util/periodic.js";
import { safeError } from "./util/safe-error.js";

export type { ControlPlaneOptions } from "./control-plane-options.js";

export interface ControlPlane {
	readonly httpUrl: string;
	readonly grpcUrl: string;
	/** 助手会话和它的事件（src/sessions/）：测试往里写事件、推事件，和助手服务的连接（之后）也经它落库、发布。 */
	readonly sessions: SessionStore;
	/** 会话的写和后台（测试用：`idle()` 等排队中的会话开始完）。 */
	readonly sessionService: SessionService;
	/** 和助手服务的事件连接此刻连着没有（测试等它断开、重连用；没有配置助手服务时恒为 false）。 */
	readonly assistantConnected: () => boolean;
	/** Agent 凭据和开发 Agent（src/agents/agent-credentials.ts）：测试用它给假 Agent 签发凭据。 */
	readonly agentCredentials: AgentCredentialService;
	/** 引擎的取消、触发和 Agent 上线（测试直接调用）。 */
	readonly engine: Pick<Engine, "cancel" | "trigger" | "onOnline">;
	/** 引擎处理的排队入口（测试用）。 */
	readonly engineMutex: Pick<Mutex, "run">;
	/** 历史运行的后台迁移（#503）：测试直接做一轮、读进度。 */
	readonly historyRuns: Pick<HistoryRuns, "sweep" | "progress">;
	/** 日志和产物的保留期清理（#18）：测试直接做一轮。 */
	readonly retention: Pick<Retention, "sweep">;
	/** 造批准执行的票据（#496，测试用：证明票据只能用一次、只认说好的接口，外面伪造不出来）。 */
	readonly approvals: { issue(grant: ApprovalGrant): string };
	/** 清理待批准的发布留下的归档（#496，周期清理的那一步；测试直接做一轮）：返回删了几个。 */
	readonly sweepPendingArchives: () => Promise<number>;
	/**
	 * 关闭控制面。**可以重复调用，第二次起拿到的是同一个 promise**（和第一次同时落定，不会比它先完成）：只关一次，不再去关已经关了的东西
	 * （第二次关连接池会拒绝）。调用方不止一个（停止信号、致命错误之后的有序退出），谁先谁后都是同一个结果，不会有一方在另一方还没关完时
	 * 就当作「关完了」去退出进程。
	 */
	close(): Promise<void>;
}

/**
 * 启动控制面：执行迁移，然后启动 HTTP API 和 Agent 网关。启动失败时抛出去的错误已经去掉数据库查询的参数
 * （{@link safeError}）：用环境变量建第一个管理员时写库失败，错误里带着密码的哈希，谁拿到这个错误去打印都不会把它带出去。
 */
export async function startControlPlane(options: ControlPlaneOptions): Promise<ControlPlane> {
	// 数值选项在启动时就检查，不合法的不启动，不留到运行时（#477、#577）：产物合计的上限随任务下发给 Agent（uint64），
	// `Infinity`、超过 2^53 − 1 的值下发时让派发出错；保留天数很大时清理的截止时间不是有效的时间，清理任务每分钟报错。
	const optionProblems = numericOptionProblems(options);
	if (optionProblems.length > 0) throw new EnvSettingsError(optionProblems, "选项");
	const listenHost = options.http?.host ?? "127.0.0.1";
	const addressProblems = addressOptionProblems({
		publicHttpUrl: options.publicHttpUrl,
		pypiMirror: options.pypiMirror,
		githubReleaseMirror: options.githubReleaseMirror,
		version: options.version ?? packageJson.version,
		derivedPublicUrl: `http://${listenHost === "0.0.0.0" || listenHost === "::" ? hostname() : formatHost(listenHost)}:65535`,
	});
	if (addressProblems.length > 0) throw new EnvSettingsError(addressProblems, "选项");
	try {
		return await start(options);
	} catch (error) {
		throw safeError(error);
	}
}

/** 两个镜像在环境变量里的名字（警告里写它，不写地址）。 */
const MIRROR_VARIABLES = {
	pypi: "SFLY_PYPI_MIRROR",
	githubRelease: "SFLY_GITHUB_RELEASE_MIRROR",
} as const;

async function start(options: ControlPlaneOptions): Promise<ControlPlane> {
	const clock = options.clock ?? systemClock;
	const logger = options.logger ?? false;
	/**
	 * 控制面自己往标准错误写错误日志的唯一出口：错误先过 `safeError`，数据库错误里的参数（密码的哈希、令牌的哈希、
	 * secret 参数的值、飞书 Webhook 的地址）不会进日志。新加的错误日志都走它，默认就是安全的；不要在这个函数里直接 `console.error`。
	 */
	const logError = (what: string, error?: unknown): void => {
		if (logger) printError(what, error);
	};
	const ackSkippedLog = new SourceLogLimit(10_000, 1000);
	const database = openDatabase(
		options.databaseUrl,
		(error) => logError("postgres connection error:", error),
		options.migrationsDir,
		{
			...(options.onFatalDatabaseError ? { onInUseError: options.onFatalDatabaseError } : {}),
			// 连接池没有关完不是又断了一条连接：自己的前缀。
			onCloseTimeout: (error) => logError("database pool shutdown:", error),
		},
	);

	if (options.engineWaits) configureEngineWaits(database.db, options.engineWaits);
	if (options.sessionWriteLockTimeoutMs !== undefined) {
		configureWriteLockTimeout(database.db, options.sessionWriteLockTimeoutMs);
	}

	let runSecrets: RunSecrets;
	let projectSecrets: ProjectSecrets;
	let peerTickets: PeerTickets;
	let vaultKey: Buffer;
	try {
		await database.migrate();
		// 钥匙文件对不上就拒绝启动：放在迁移之后、任何别的写库（共享令牌、引擎恢复）之前，失败的启动不改动运行和任务。
		await mkdir(options.dataDir, { recursive: true });
		const vault = await openVaultKey(options.dataDir, database.db);
		vaultKey = vault;
		// 迁移 packages_per_project 之后节点包归档按项目分路径（#502）：在钥匙核对之后（数据库和数据目录确认是一套）才动文件；
		// 搬不成的让启动失败，不带着找不到归档的版本运行。
		const archives = await moveArchivesToProjectLayout(database.db, options.dataDir);
		if (archives.failed.length > 0) throw new Error(describeArchiveMove(archives));
		if (archives.moved > 0 && logger) printInfo(describeArchiveMove(archives));
		for (const line of archives.cleanup) if (logger) printWarning(`sfly: ${line}`);
		runSecrets = new RunSecrets(new RunVaults(vault));
		projectSecrets = new ProjectSecrets({ db: database.db, clock, key: vault });
		// 升级时把运行预设里存的 secret 值、场景版本里 secret 参数的默认值搬成项目密钥，飞书 Webhook 地址改成加密存放（#503），
		// 做完才开始服务。日志里只有数量。
		const moved = await movePresetSecrets(database.db, projectSecrets);
		if (moved.presets > 0 && logger) {
			printInfo(
				`sfly: 升级时处理了 ${moved.presets} 个运行预设，把其中 ${moved.values} 个 secret 值搬成了项目密钥（#503）`,
			);
		}
		const rewritten = await moveVersionSecrets(database.db, projectSecrets);
		if (rewritten.scenarios > 0 && logger) {
			printInfo(
				`sfly: 升级时改写了 ${rewritten.scenarios} 个场景的 ${rewritten.versions} 个版本，把 ${rewritten.values} 个 secret 默认值搬成了项目密钥（#503）`,
			);
		}
		// 飞书机器人的 Webhook 地址搬成密文（#503）。
		const sealedBots = await sealWebhookUrls(database.db, vault);
		if (sealedBots > 0 && logger) {
			printInfo(`sfly: 升级时把 ${sealedBots} 个飞书机器人的 Webhook 地址改成了加密存放（#503）`);
		}
		if (logger) {
			for (const { scenario, version } of await reservedParamVersions(database.db)) {
				printWarning(
					`sfly: 场景「${scenario}」第 ${version} 版有叫 __proto__ 的参数：新版本不允许这个名字，用到它的预设和触发可能出错，请改名后保存新版本`,
				);
			}
		}
		peerTickets = await PeerTickets.open(database.db, vault, clock.now(), (event) => {
			logError(
				`sfly: 公布中的钥匙库里有 ${event.stored} 把，只公布 ${event.published} 把（保留签名钥匙 ${event.signingKid ?? "（没有）"}，其余取最新启用的）；` +
					`被截掉的旧钥匙（最早的启用于 ${event.oldestDroppedActivatesAt.toISOString()}）签过的票据可能被 Agent 拒绝，` +
					"用 rotate-peer-key --revoke-old 恢复",
			);
		});
		// 共享令牌登记成默认项目的旧式 Agent 凭据（ADR 0029）。
		await registerSharedAgentToken(database.db, clock, options.agentToken);
	} catch (error) {
		await database.close();
		throw error;
	}

	let webApp: Awaited<ReturnType<typeof loadWebApp>> | undefined;
	try {
		webApp = options.webDir === undefined ? undefined : await loadWebApp(options.webDir);
	} catch (error) {
		await database.close();
		throw error;
	}
	const sdkWheels = await loadSdkWheels(options.sdkWheelDir, (length) => {
		if (logger) printWarning(`sfly: SDK wheel 目录里有文件名长达 ${length} 个字符的文件，已跳过`);
	});
	const clientTarballs = await loadClientTarballs(options.clientPackageDir);
	let docs: Awaited<ReturnType<typeof loadUserDocs>>;
	try {
		docs = await loadUserDocs(options.docsDir);
	} catch (error) {
		await database.close();
		throw error;
	}
	const version = options.version ?? packageJson.version;
	let installScript: string;
	try {
		installScript = await loadInstallScript(
			options.installScriptFile ??
				fileURLToPath(new URL("./agent-binaries/install.sh", import.meta.url)),
		);
	} catch (error) {
		await database.close();
		throw error;
	}
	const agentBinaries = new AgentBinaries(options.agentBinaries ?? {}, version);
	const mutex = new Mutex();
	const hub = new AgentHub({
		db: database.db,
		clock,
		mutex,
		version,
		...(options.minAgentVersion === undefined ? {} : { minAgentVersion: options.minAgentVersion }),
		...(options.installStatusTimers === undefined
			? {}
			: { installStatusTimers: options.installStatusTimers }),
		onError: logError,
	});
	// 项目的工作台（`projects.workbench_agent`，#549）：登记在引擎的锁里和连接的登记互斥；任何项目登记了工作台，Hello 就只认 Agent 凭据。
	const workbench = new ProjectWorkbench({ db: database.db, mutex });
	await hub.markAllOffline();
	// 登录注销、用户停用、令牌吊销都从同一个广播出去：路由层据此关掉受影响的事件流。
	const revocations = new RevocationBus();
	// 会话令牌触发的运行、保存的场景版本，在同一个事务里给会话写平台记录（#547）：引擎和场景存储都用它。
	// 一轮开始时签发会话令牌、一轮和会话结束时吊销它，也在这里的事务里（`./sessions/session-tokens.ts`）。
	const sessions = new SessionStore({
		db: database.db,
		clock,
		onError: (what, error) => logError(`sfly: ${what}`, error),
		// 会话令牌吊销了（事务已经提交）：用它打开着的事件流跟着关掉。
		onTokensRevoked: (tokenIds) => {
			for (const tokenId of tokenIds) revocations.emit({ type: "token", tokenId });
		},
	});
	const orchestrations = new OrchestrationStore({
		db: database.db,
		clock,
		sessions,
		size: options.scenarioSizeHooks,
	});
	let publicHttpUrl = "";
	const mirrors: Mirrors = { pypi: options.pypiMirror, githubRelease: options.githubReleaseMirror };
	// 不用登录就能读的地方（/install.sh、/sdk/project-settings）用去掉用户名和密码的地址（#755）；去不干净的那个当没配，打一条警告
	// （只写是哪个环境变量，不写地址）。Welcome 只对带 Agent 凭据的连接用上面的原值，以旧方式连接的用去掉的这份（#494）。
	const published = publicMirrors(mirrors);
	for (const key of published.withheld) {
		if (logger) {
			printWarning(
				`sfly: ${MIRROR_VARIABLES[key]} 地址里的用户名和密码没能去掉（写法认不出来），/install.sh、/sdk/project-settings 和以旧方式连接的 Agent 握手时都把它当作没配；带 Agent 凭据的 Agent 握手时下发的不受影响`,
			);
		}
	}
	let publicGrpcUrl = "";
	const packages = createPackageRepository({ db: database.db, clock, dataDir: options.dataDir });
	// 控制台里运行页的链接（带运行所在的项目，#499）：配置了对外地址时是完整的地址，否则是路径（#449 的说明里用）。
	const runLink = (project: string, runId: string) =>
		`${options.publicHttpUrl?.replace(/\/+$/, "") ?? ""}${runPagePath(project, runId)}`;
	const preflight = createPreflight({ version, now: () => clock.now(), runLink });
	const logs = new TaskLogs({
		db: database.db,
		clock,
		dataDir: options.dataDir,
		runSecrets,
		limitBytes: options.logLimitBytes,
	});
	// 控制面直接向飞书机器人的 Webhook 地址发请求（ADR 0020），不经代理。
	const feishu = new FeishuClient(options);
	const feishuError = (error: unknown) => logError("feishu delivery failed:", error);
	const feishuBots = new FeishuBots({
		db: database.db,
		clock,
		key: vaultKey,
		logs,
		onError: feishuError,
	});
	const feishuDelivery = new FeishuDelivery({
		db: database.db,
		clock,
		bots: feishuBots,
		client: feishu,
		logs,
		onError: feishuError,
	});
	// 运行通知卡片里「查看运行」的链接只在配置了对外地址（SFLY_PUBLIC_URL）时给：默认的监听地址不一定是用户打得开的地址。
	const configuredUrl = options.publicHttpUrl?.replace(/\/+$/, "");
	const notifications = new TaskNotifications({
		db: database.db,
		clock,
		logs,
		delivery: feishuDelivery,
	});
	// 指标要在引擎之前建好：任务上报指标要先于引擎处理（运行监控、关注项读数、控制台都读它）。
	const metricRetention = new MetricRetention({
		db: database.db,
		clock,
		retentionDays: options.metricRetentionDays,
		onPostponed: () => logError("sfly: 指标的清理推迟到下一轮"),
	});
	const metrics = new TaskMetrics({
		secrets: (runId, work) => logs.withRunSecrets(runId, work),
		db: database.db,
		clock,
		retention: metricRetention,
		limitBytes: options.metricLimitBytes,
	});
	const metricQueries = new MetricQueries({ db: database.db, clock, metrics });
	const releases = new Releases({
		db: database.db,
		clock,
		secrets: runSecrets,
		onError: logError,
	});
	const engine = new Engine({
		masking: new WriteMasking(runSecrets, projectSecrets),
		releases,
		runLink,
		db: database.db,
		clock,
		mutex,
		hub,
		sessions,
		runInputLimitBytes: options.runInputLimitBytes,
		runOutputLimitBytes: options.runOutputLimitBytes,
		assignContent: createAssignContent(
			{
				packageArchiveUrl: (project, name, version) =>
					`${publicHttpUrl}/projects/${project}/packages/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}/archive`,
				artifactUploadUrl: (taskId) => artifactBaseUrl(publicHttpUrl, taskId),
				artifactLimitBytes: options.artifactLimitBytes ?? DEFAULT_ARTIFACT_LIMIT_BYTES,
			},
			{ peers: peerTickets, clock },
			{
				wireBytes: options.dispatchHooks?.wireBytes,
				limit: options.dispatchHooks?.limits?.messageBytes,
				afterResolve: options.dispatchHooks?.afterResolve,
			},
		),
		admitTrigger: createTriggerAdmission({
			preflight,
			paramsCheck: createParamsCheck(),
			secrets: projectSecrets,
		}),
		notifications: new EngineNotifications({
			delivery: feishuDelivery,
			runUrl: (project, runId) =>
				configuredUrl ? `${configuredUrl}${runPagePath(project, runId)}` : undefined,
			onError: (error, runId) => {
				logError(`run notification: not sent for run ${runId}:`, error);
			},
		}),
		leaseMs: options.leaseMs,
		peerWelcome: createPeerWelcome(peerTickets, clock),
		welcomeMaxBytes: options.welcomeMaxBytes,
		hooks: options.dispatchHooks,
		log: (message) => {
			options.dispatchHooks?.log?.(message);
			logError(message);
		},
		// 任务编号过长、没有回 Ack：只写 Agent 名和编号的字节数；同一台 Agent 10 秒一行。
		onAckSkipped: ({ agent, bytes }) => {
			const admitted = ackSkippedLog.admit(agent, clock.now().getTime());
			if (admitted === undefined) return;
			const skipped = admitted.suppressed > 0 ? `（之前还有 ${admitted.suppressed} 次没有写）` : "";
			logError(`sfly: Agent ${agent} 上报的任务编号长 ${bytes} 字节，没有回 Ack${skipped}`);
		},
		agentEnvironment: createAgentEnvironment({
			version,
			sdkWheel: (agentVersion) => {
				const wheel = sdkWheels.find((w) => w.version === agentVersion);
				return wheel && { url: sdkWheelUrl(publicHttpUrl, wheel), sha256: wheel.sha256 };
			},
			mirrors,
			publicMirrors: published.mirrors,
			packageIndexUrl: () => `${publicHttpUrl}/simple/`,
			agentBinary: async (arch) => {
				const binary = await agentBinaries.find(version, arch);
				return binary && { url: agentBinaryUrl(publicHttpUrl, binary), sha256: binary.sha256 };
			},
		}),
	});
	// 重启恢复：状态都在 PG，给租约和排队超时留出 Agent 重连的时间（#15）；升级前停在已移除的等待节点上的任务
	// （ADR 0028）、目标 Agent 属于别的项目的任务（#610）按配置错误失败，某个历史运行出错时记日志、跳过，不挡住启动。
	await engine.recover((error, task) => {
		logError(
			`recover: 运行 ${task.runId} 的任务 ${task.id} 在启动恢复时按配置错误失败出错，已跳过:`,
			error,
		);
	});
	const actions = new TaskActions({
		db: database.db,
		clock,
		logs,
		runChanges: engine.runChanges,
	});
	const artifacts = new ArtifactStore({
		db: database.db,
		clock,
		dataDir: options.dataDir,
		limitBytes: options.artifactLimitBytes,
		uploadIdleMs: options.artifactUploadIdleMs,
	});
	// 上次进程被杀、断电时留下的上传临时文件：开始监听之前清掉（这时没有上传在做）；清不掉不挡住启动。
	await artifacts
		.sweepUploadTemp()
		.then((count) => {
			if (count > 0 && logger) printInfo(`sfly: 清掉了上次留下的 ${count} 个上传临时文件`);
		})
		.catch((error) => logError("sfly: 清理上次留下的上传临时文件失败：", error));
	const retention = new Retention({
		db: database.db,
		clock,
		dataDir: options.dataDir,
		retentionDays: options.retentionDays,
		purgeWaitMs: options.purgeWaitMs,
		onPostponed: (runId) => logError(`sfly: 保留期清理推迟了运行 ${runId}`),
		deletingVault: (runId, work) => runSecrets.deleting(runId, work),
	});
	// 历史运行的后台迁移（#503）：分批做，不阻塞启动；成功的只记数量，失败的记运行 ID 和原因、下一轮再试。
	const historyRuns = new HistoryRuns({
		db: database.db,
		clock,
		dataDir: options.dataDir,
		secrets: runSecrets,
		logs,
		metrics,
		onMigrated: (count) => {
			if (logger) printInfo(`sfly: 历史运行迁移：这一轮把 ${count} 个运行改成了写入时打码（#503）`);
		},
		onFailed: (runId, error) => logError(`sfly: 历史运行 ${runId} 迁移失败，下一轮再试：`, error),
	});
	// 本地账号与登录（ADR 0029）：第一个管理员由初始管理员环境变量或一次性的初始化码建出。
	const setupCode = new SetupCode(options.dataDir);
	const accounts = new AccountService({
		db: database.db,
		clock,
		setupCode,
		scrypt: options.scrypt,
		dummyHash: options.dummyHash,
		loginIdleMs: options.loginIdleMs,
		throttle: new LoginThrottle(clock, options.loginThrottle),
		passwordGate: new PasswordGate(options.passwordGate),
		revocations,
	});
	// 假哈希提前算好（不等第一个不存在的登录名）；算不出来不挡启动，用到时再算。
	void accounts.warmUp().catch(() => {});
	const tokens = new TokenService({ db: database.db, clock, revocations });
	// 项目和成员：移出项目时广播，他在这个项目里打开的事件流跟着关（#499）。
	const membership = new ProjectMembership({ db: database.db, clock, revocations });
	// Agent 凭据吊销时，用它连着的 Agent 连接断开（#492）。
	const agentCredentials = new AgentCredentialService({
		db: database.db,
		clock,
		onRevoked: (ids) => hub.closeByCredentials(ids),
	});
	// 用户被停用：他名下的开发 Agent 的凭据停止有效（Hello 拒绝，见 agent-auth.ts），已连着的连接断开。凭据不吊销：启用之后恢复。
	const stopClosingDevAgents = accounts.onRevoked((revocation) => {
		if (revocation.type !== "user") return;
		agentCredentials
			.liveIdsOfUser(revocation.userId)
			.then((ids) => hub.closeByCredentials(ids))
			.catch((error) => logError("sfly: 用户停用时断开他的开发 Agent 失败", error));
	});
	try {
		await bootstrapFirstAdmin({
			accounts,
			setupCode,
			initialAdmin: options.initialAdmin,
			log: (message) => {
				if (logger) printInfo(message);
			},
		});
	} catch (error) {
		await database.close();
		throw error;
	}
	const publicUrl = options.publicHttpUrl?.replace(/\/+$/, "");
	// 助手默认关闭：没配好时写明原因（日志里一行，就绪状态里也写）。
	const assistant = assistantSetup({ url: options.assistantUrl, secret: options.assistantSecret });
	if (!assistant.configured && logger) printInfo(`sfly: 助手没有开启：${assistant.reason}`);
	const assistantClient = assistant.configured
		? new AssistantClient(assistant.config, {
				...(options.assistantCommandTimeoutMs !== undefined && {
					timeoutMs: options.assistantCommandTimeoutMs,
				}),
				...(options.assistantEventsIdleMs !== undefined && {
					eventsIdleMs: options.assistantEventsIdleMs,
				}),
			})
		: undefined;
	// 助手服务的事件连接（下面、网关起来之后才建）：HTTP 在那之前就开始监听了，这几毫秒里进来的请求走就绪状态会问「连着没有」，
	// 所以先声明；还没建好当作没连上（503，不是引用还没初始化的 ReferenceError → 500）。
	let assistantConnection: AssistantConnection | undefined;
	const probes = probeConfig(options.workbenchProbes);
	if (probes.problem) printWarning(`sfly: ${probes.problem}`);
	const exposure = new WorkbenchExposure({
		db: database.db,
		hub,
		clock,
		enabled: assistantClient !== undefined,
		probes: probes.probes,
		probe: options.workbenchProbe ?? httpProbe,
		log: (message, error) => logError(`sfly: ${message}`, error),
	});
	// 事件连接连不上时兜底不判中断、也不开始新的一轮；连接还没建好（只有配置了助手服务时才有这个函数）就是没连上。
	const assistantConnected = assistantClient && {
		assistantConnected: (): boolean => assistantConnection?.connected ?? false,
	};
	// 助手此刻能不能用：只构造这一个，会话服务和会话路由拿同一个（`/health` 的缓存和「同时来的请求共用一次」靠只有一个实例）。
	const readiness = new AssistantReadiness({
		setup: assistant,
		client: assistantClient,
		db: database.db,
		hub,
		clock,
		workbench,
		exposure,
		...assistantConnected,
		log: (message, error) => logError(`sfly: ${message}`, error),
	});
	const sessionService = new SessionService({
		sessions,
		clock,
		peerTickets,
		setup: assistant,
		client: assistantClient,
		readiness,
		...(options.sessionStopGraceMs !== undefined && { stopGraceMs: options.sessionStopGraceMs }),
		...(options.onSessionEnded && { onEnded: options.onSessionEnded }),
		...assistantConnected,
		log: (message, error) => logError(`sfly: ${message}`, error),
	});
	const api = buildHttpApi({
		database,
		clock,
		logger,
		hub,
		orchestrations,
		presets: new PresetStore({ db: database.db, clock, secrets: projectSecrets }),
		engine,
		packages,
		preflight,
		logs,
		actions,
		sessions,
		sessionService,
		readiness,
		metrics,
		metricQueries,
		retention,
		historyRuns,
		vaultKey,
		pendingArchives: new PendingArchives(options.dataDir),
		artifacts,
		publicConfig: {
			httpUrl: () => publicHttpUrl,
			grpcUrl: () => publicGrpcUrl,
			version,
			// 公开的地方（不用登录的 /install.sh、/sdk/project-settings）不带用户名和密码；Welcome 用上面的原值（#755）。
			mirrors: published.mirrors,
			mirrorsWithheld: published.withheld,
		},
		sdkWheels,
		stdIndex: createStdIndex({
			packages,
			onSkipped: (version, reason) => {
				logError(`package index: sfly-std ${version} is not listed:`, reason);
			},
		}),
		clientTarballs,
		agentBinaries,
		installScript,
		docs,
		feishuBots,
		feishu,
		projectSecrets,
		sseHeartbeatMs: options.sseHeartbeatMs,
		logScanBytes: options.logScanBytes,
		webApp,
		corsOrigins: options.corsOrigins,
		accounts,
		tokens,
		agentCredentials,
		workbench,
		membership,
		loginIdleMs: options.loginIdleMs,
		// 登录 Cookie 的跨站检查：配置的公开地址（反向代理后面是浏览器看到的地址），加上开发时 vite 的地址；
		// 没有配置公开地址时用请求的 Host 兜底。
		origins: {
			origins: [
				...(publicUrl && URL.canParse(publicUrl) ? [new URL(publicUrl).origin] : []),
				...(options.sameOrigins ?? []),
			],
			hostFallback: publicUrl === undefined,
		},
		publicHttps: publicUrl?.startsWith("https://") ?? false,
		publicUrl,
		trustProxy: options.trustProxy,
		streamRecheckMs: options.streamRecheckMs,
	});
	const httpHost = options.http?.host ?? "127.0.0.1";
	// 先让路由和插件登记完：Fastify 的 `listen` 里面会先做 `ready`，登记出错（重复的路由、schema 写错……）也从 `listen` 抛出来，
	// 下面把 `listen` 的错误都换成「监听失败」会盖掉真正的原因（哪条路由、哪里不对），还把人指到 SFLY_HTTP_HOST。`ready` 在监听之前做，
	// 登记的错误照原样出来；之后 `listen` 抛出的才都是监听失败。
	await api.ready();
	// 上次在执行中途退出、留在「执行中」的待批准的操作（#496）记成失败、结果未知：开始服务之前做完，不自动重做。
	await api.pendingOperations?.recover();
	// 没有对应的待批准、执行中的操作的归档（失效、作废的，上次在写完和登记之间退出留下的）：开始服务之前删掉。
	await api.pendingOperations?.sweepArchives();
	// 监听不了时的说明只有变量名、端口和错误码（util/listen-error.ts）：Node 的报错会把监听地址原样带出来。
	await listening("http", options.http?.port ?? 0, () =>
		api.listen({ host: httpHost, port: options.http?.port ?? 0 }),
	);
	const httpPort = (api.server.address() as AddressInfo).port;
	const httpUrl = `http://${formatHost(httpHost)}:${httpPort}`;
	publicHttpUrl = (
		options.publicHttpUrl ??
		(httpHost === "0.0.0.0" || httpHost === "::" ? `http://${hostname()}:${httpPort}` : httpUrl)
	).replace(/\/+$/, "");

	const sessionError = (error: unknown) => logError("agent session error:", error);
	// 握手之前超限的日志的限频（同一个来源地址 10 秒一行，最多记 1000 个来源）。
	const tooLargeLog = new SourceLogLimit(10_000, 1000);
	const belowMinimumLog = new SourceLogLimit(10 * 60_000, 1000);
	const limitedLog = new SourceLogLimit(10_000, 1000);
	// 握手之前被拒绝、关闭的连接（时限到了、连接数超限，#724）：没有认证，可以不停地重复，所以按「原因加来源地址」限频，同样 10 秒一行。
	const refusedLog = new SourceLogLimit(10_000, 1000);
	// 总连接数满、总的没握手的连接数满：不分来源，10 秒一行汇总各原因的条数。
	const refusalSummary = connectionRefusalLog(options.agentHandshakeTimers, logError);
	// 被拒绝的握手：同一台 10 秒一行。
	const rejectedLog = new SourceLogLimit(10_000, 1000);
	// 监听成功之后服务器对象上的错误（接受连接时的系统错误）：只写错误码，同一个错误码按时间窗口只写一行。
	const acceptError = (error: Error) => {
		const code = safeErrorCode(error);
		const admitted = refusedLog.admit(`accept ${code}`, clock.now().getTime());
		if (admitted === undefined) return;
		const skipped = admitted.suppressed > 0 ? `（之前还有 ${admitted.suppressed} 次没有写）` : "";
		logError(`sfly: 接受连接时出错（${code}），这一次连接没有建立${skipped}`);
	};
	api.server.on("error", acceptError);
	const authSlots = options.agentAuthSlots ?? new AuthSlots();
	const orphanReaper = new OrphanReaper({
		gate: authSlots.gate,
		open: reaperConnection(options.databaseUrl),
		onLog: (message) => logError(`sfly: ${message}`),
	});
	let gateway: Awaited<ReturnType<typeof startAgentGateway>>;
	try {
		gateway = await startAgentGateway({
			host: options.grpc?.host ?? "127.0.0.1",
			port: options.grpc?.port ?? 0,
			readMaxBytes: options.agentMessageMaxBytes,
			handshakeTimeoutMs: options.agentHandshakeTimeoutMs,
			handshakeMaxBytes: options.agentHandshakeMaxBytes,
			onSessionRejected: ({ agent, source, message }) => {
				const admitted = rejectedLog.admit(`${agent} ${source}`, clock.now().getTime());
				if (admitted === undefined) return;
				const skipped =
					admitted.suppressed > 0 ? `（之前还有 ${admitted.suppressed} 次没有写）` : "";
				logError(`sfly: 拒绝了 Agent ${agent}（来源地址 ${source}）的握手：${message}${skipped}`);
			},
			handshakeTimers: options.agentHandshakeTimers,
			authSlots,
			connectionBudget: options.agentConnectionBudget,
			maxConnections: options.agentMaxConnections,
			maxPrehandshakePerSource: options.agentMaxPrehandshakePerSource,
			maxPrehandshake: options.agentMaxPrehandshake,
			// 只写原因和来源地址（没有认证、不知道是谁），不带任何内容；同一个来源同一个原因 10 秒写一行，带上省掉的次数。
			onPreHandshakeRefused: ({ source, reason }) => {
				if (refusalSummary.take(reason)) return;
				const admitted = refusedLog.admit(`${reason} ${source}`, clock.now().getTime());
				if (admitted === undefined) return;
				const skipped =
					admitted.suppressed > 0 ? `（这个来源地址之前还有 ${admitted.suppressed} 次没有写）` : "";
				const what = {
					handshake_timeout: "没有在时限内完成握手，关闭这条连接",
					too_many_unauthenticated_from_source: "被拒绝：这个来源地址上还没完成握手的连接太多",
					connection_budget_full: "被拒绝：控制面暂时繁忙",
					request_expired: "没有完成握手，关闭这条请求",
					auth_expired: "没有完成握手，关闭这条请求",
				}[reason];
				logError(`sfly: 来源地址 ${source} 的连接（握手之前）${what}${skipped}`);
			},
			// 只写来源地址和错误码（已过滤，见 safeErrorCode），不带请求的内容和错误的文字；同一个来源按时间窗口只写一行，带上省掉的次数。
			onRequestRejected: ({ source, code }) => {
				const admitted = refusedLog.admit(`request ${source}`, clock.now().getTime());
				if (admitted === undefined) return;
				const skipped =
					admitted.suppressed > 0 ? `（这个来源地址之前还有 ${admitted.suppressed} 次没有写）` : "";
				logError(`sfly: 来源地址 ${source} 的一条请求处理不了（${code}），关闭这条请求${skipped}`);
			},
			// 只写是哪台 Agent（握手之前是来源地址）、声明的大小和上限，不带消息的任何内容。
			// 握手之前的（没有认证）按来源地址限频：同一个来源在一个窗口里只写一行，带上这段时间里省掉的次数。
			onMessageTooLarge: ({ agent, source, size, limit }) => {
				let skipped = "";
				if (agent === undefined) {
					const admitted = tooLargeLog.admit(source, clock.now().getTime());
					if (admitted === undefined) return;
					if (admitted.suppressed > 0) {
						skipped = `（这个来源地址之前还有 ${admitted.suppressed} 次没有写）`;
					}
				}
				logError(
					`sfly: ${agent === undefined ? `来源地址 ${source} 的连接（握手之前）` : `Agent ${agent}`}发来的消息超过上限（声明 ${size} 字节，上限 ${limit} 字节），关闭这条连接${skipped}`,
				);
			},
			// 保活销毁了没有应答的连接：写一行日志，同一个来源不重复刷屏。
			onKeepaliveDestroyed: keepaliveLog(new SourceLogLimit(10_000, 1000), logError, () =>
				clock.now().getTime(),
			),
			onServerError: acceptError,
			hub,
			controlPlaneUrl: () => publicHttpUrl,
			// 版本太旧的 Agent 退避重连，每次都会被拒：同一台 10 分钟写一行。
			onBelowMinimum: ({ project, agent, message }) => {
				const admitted = belowMinimumLog.admit(`${project}/${agent}`, clock.now().getTime());
				if (admitted === undefined) return;
				if (logger) printWarning(`sfly: 项目 ${project} 的${message}`);
			},
			// 不带任务编号、键和值；同一台 Agent 的同一种情况不重复写，跳过的次数带在下一行里。
			onListLimited: ({ project, agent, what }) => {
				const admitted = limitedLog.admit(`${project}/${agent} ${what}`, clock.now().getTime());
				if (admitted === undefined || !logger) return;
				const skipped =
					admitted.suppressed > 0 ? `（之前还有 ${admitted.suppressed} 次没有写）` : "";
				const text = {
					running_tasks: "上报的运行中的任务超过上限，多出的当作没有上报",
					action_events: "动作事件超过上限，多出的已丢弃",
					action_fields: "动作字段超过上限，多出的已丢弃",
					metric_labels: "指标点的标签个数超过上限，这些点已丢弃",
				}[what];
				printWarning(`sfly: 项目 ${project} 的 Agent ${agent}：${text}${skipped}`);
			},
			// 日志、进度、指标、ctx.notify 的通知、动作摘要和安装状态不改变运行状态，不经过引擎（src/logs/task-logs.ts、
			// src/metrics/task-metrics.ts、src/feishu/task-notifications.ts、src/actions/task-actions.ts、src/agents/agent-hub.ts）。
			handler: {
				onOnline: (conn, running) => engine.onOnline(conn, running),
				async onMessage(conn, message) {
					if (metrics.handles(message)) return metrics.onMessage(conn, message);
					if (logs.handles(message)) return logs.onMessage(conn, message);
					if (notifications.handles(message)) return notifications.onMessage(conn, message);
					if (actions.handles(message)) return actions.onMessage(conn, message);
					if (message.body.case === "install") return hub.recordInstall(conn, message.body.value);
					// 任务结束：先写入它的指标（Agent 在结果之前发完最后的点）。写不进去时记下来、照常处理结果：
					// 没写入的点留在内存里，由周期写入重试有限次（src/metrics/task-metrics.ts）。
					if (message.body.case === "result") {
						await metrics.flushTask(message.body.value.taskId).catch(sessionError);
					}
					return engine.onMessage(conn, limitOutputs(message));
				},
			},
			// 登记工作台之后只接受 Agent 凭据：开关每次从库里得出（`projects.workbench_agent`），控制面重启之后照旧。
			authenticator: new AgentAuthenticator({
				db: database.db,
				clock,
				requireAgentCredential: (handle) => workbench.credentialRequired(handle),
			}),
			onError: sessionError,
		});
	} catch (error) {
		await orphanReaper.close();
		feishuDelivery.close();
		await feishu.close();
		await api.close();
		await database.close();
		throw error;
	}
	publicGrpcUrl = (
		options.publicGrpcUrl ?? gatewayUrlFrom(publicHttpUrl, new URL(gateway.url).port)
	).replace(/\/+$/, "");

	// 助手服务的事件连接：配置了助手服务的话打开，断了按退避重连（src/sessions/assistant-connection.ts）。
	assistantConnection = assistantClient
		? new AssistantConnection({
				client: assistantClient,
				sessions,
				recovery: {
					restarted: (candidates): Promise<number> => sessionService.assistantRestarted(candidates),
					eventsLost: (): Promise<number> => sessionService.assistantEventsLost(),
					connected: (): Promise<void> => sessionService.onAssistantConnected(),
				},
				log: (message, error) => logError(`sfly: ${message}`, error),
				reconnect: options.assistantReconnectMs && {
					minMs: options.assistantReconnectMs.min,
					maxMs: options.assistantReconnectMs.max,
				},
			})
		: undefined;
	assistantConnection?.start();
	// 兜底：超过 30 分钟没有持久事件的「在做」的会话按中断处理，项目才能再开始新的一轮（控制面启动时先收拾一遍）。
	await sessionService
		.expireStale()
		.catch((error) => logError("sfly: 收拾一直在做的会话失败：", error));
	// 重启前有会话在排队、项目里却没有会话在做的：开始排队最早的那个（#544）。
	await sessionService
		.startWaiting()
		.catch((error) => logError("sfly: 开始排队中的会话失败：", error));

	// 会话构建的回收（#795）：会话结束、没有没结束的运行用它之后删掉。
	const sessionBuildReclaim = new SessionBuildReclaim({
		db: database.db,
		dataDir: options.dataDir,
		onError: logError,
	});
	// 周期扫描（src/util/periodic.ts：上一次没结束时跳过本次）；是否到期都只按注入的时钟判断。
	const fail = (what: string) => (error: unknown) => logError(`${what} failed:`, error);
	// 间隔：给了的或默认的，不短于部署者设的最短间隔（`backgroundMinIntervalMs`）。
	const every = (job: keyof typeof BACKGROUND_INTERVALS_MS, given: number | undefined) =>
		backgroundInterval(given ?? BACKGROUND_INTERVALS_MS[job], options.backgroundMinIntervalMs);
	const sweeps = [
		periodic(
			every("session", options.sessionSweepIntervalMs),
			async () => {
				await sessionService.expireStale();
				// 兜底：有会话排队、却没有会话在做的项目，开始排队最早的那个（开始它的那一次没做完时）。
				await sessionService.startWaiting();
			},
			fail("session sweep"),
		),
		// 能力端口票据的公钥（#504）：管理命令轮换过、旧钥匙到了停用时间，推给在线的 Agent。
		periodic(
			every("peerKey", options.peerKeySweepIntervalMs),
			peerKeyPublisher(peerTickets, hub, clock),
			fail("peer key refresh"),
		),
		// 工作台够不够得着项目外 Agent 的能力端口（#498）：到期的才探。
		periodic(
			every("exposure", options.exposureSweepIntervalMs),
			() => exposure.sweep(),
			fail("exposure sweep"),
		),
		// 任务租约过期与排队超时（#15）。
		periodic(every("sweep", options.sweepIntervalMs), () => engine.expireTasks(), fail("sweep")),
		// 日志和产物的保留期清理（#18）；指标分区的提前创建与到期删除（#32）。
		periodic(
			every("retention", options.retentionSweepIntervalMs),
			async () => {
				await metricRetention.sweep().catch(fail("metric retention sweep"));
				await sessionBuildReclaim.sweep().catch(fail("session build reclaim"));
				await api.pendingOperations?.sweepArchives().catch(fail("pending archive sweep"));
				await artifacts.reclaimUnresolved().catch(fail("artifact reclaim"));
				await retention.sweep();
			},
			fail("retention sweep"),
		),
		// 历史运行的后台迁移（#503）。
		periodic(
			every("historyRuns", options.historyRunsSweepIntervalMs),
			() => historyRuns.sweep(),
			fail("history runs sweep"),
		),
		// 指标：写入攒了约 10 秒的当前段（#29）。
		periodic(
			every("metricFlush", options.metricFlushIntervalMs),
			() => metrics.flushDue(),
			fail("metric flush"),
		),
		// 飞书发送队列（ADR 0020）：消息入队时已经立即唤醒投递，这里兜底（控制面重启前入队的、投递循环出错退出的）。
		periodic(
			every("feishu", options.feishuSweepIntervalMs),
			() => feishuDelivery.wake(),
			fail("feishu sweep"),
		),
	];
	// 重启前还在排队的消息接着投递。
	feishuDelivery.wake();

	/** 关闭只做一次：重复调用（收到几个停止信号）拿到同一个结果，不再去关已经关了的东西（第二次关连接池会拒绝）。 */
	let closing: Promise<void> | undefined;
	const close = async (): Promise<void> => {
		stopClosingDevAgents();
		await assistantConnection?.close();
		await Promise.all(sweeps.map((s) => s.stop()));
		// 后台「补发中止、等结局」「开始排队中的会话」：放弃等待（不为它们延长关闭的上限，也不在关闭时自己补结局）；重启之后这些会话
		// 还是在做的：中止已经发出，助手服务带回结局就照常收下，带不回来由兜底结束（#545）。
		await sessionService.close();
		await retention.idle();
		await historyRuns.idle();
		await releases.idle();
		await metricRetention.idle();
		hub.closeAll();
		await gateway.close();
		refusalSummary.close();
		await orphanReaper.close();
		// 正常关闭时写入内存里尚未写库的指标。
		await metrics.close().catch(fail("metric flush"));
		// 等待已排队的状态变更（例如 Agent 下线）落库后再关闭连接池。
		await mutex.run(async () => {});
		// 飞书：不再发新的请求，等还在路上的请求几秒（回来的照常记下，重启后不再发，#896）；再中断剩下的（中断的消息
		// 不记结果，留在队列里），api.close() 才不会等它们。
		feishuDelivery.close();
		await feishuDelivery.settle(FEISHU_SHUTDOWN_GRACE_MS);
		await feishu.close();
		await feishuDelivery.idle();
		await api.close();
		await database.close();
	};

	return {
		httpUrl,
		grpcUrl: gateway.url,
		sessions,
		sessionService,
		assistantConnected: () => assistantConnection?.connected ?? false,
		agentCredentials,
		engine,
		engineMutex: mutex,
		historyRuns,
		retention,
		sweepPendingArchives: async () => (await api.pendingOperations?.sweepArchives()) ?? 0,
		approvals: {
			issue: (grant) => {
				const guard = api.accessGuard;
				if (guard === null) throw new Error("没有访问检查");
				return guard.issueApproval(grant);
			},
		},
		close: () => {
			closing ??= close();
			return closing;
		},
	};
}

function formatHost(host: string): string {
	return host.includes(":") ? `[${host}]` : host;
}
