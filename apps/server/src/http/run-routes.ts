import { ResolveBudget } from "@sfly/orchestration";
import { type AdminActionDone, type MetricIncrement, type RunView, runsApi } from "@sfly/schema";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AgentHub } from "../agents/agent-hub.js";
import { agentWaits } from "../agents/queue-wait.js";
import { noteAdminDone } from "../auth/access-result.js";
import type { Db } from "../db/database.js";
import { planRun } from "../engine/chain.js";
import type { Engine } from "../engine/engine.js";
import { runNotificationBotWarnings } from "../feishu/bot-checks.js";
import type { ProgressEvent } from "../logs/task-logs.js";
import { referencedAgentStatus } from "../orchestrations/orchestration-list.js";
import type { OrchestrationStore } from "../orchestrations/orchestration-store.js";
import type { PresetStore } from "../presets/preset-store.js";
import { entryParams } from "../presets/preset-validity.js";
import { toPresetView } from "../presets/preset-view.js";
import { DEFAULT_PROJECT } from "../projects/project-id.js";
import {
	defaultSecretNames,
	secretRefUnknownProblems,
	withRefDefaults,
} from "../runs/default-secret-refs.js";
import { type Preflight, preflightWarnings } from "../runs/preflight.js";
import { rawScenario } from "../runs/raw-scenario.js";
import { TRIGGER_RESOLVE_TOTAL_BYTES } from "../runs/resolve-limits.js";
import { listRuns } from "../runs/run-list.js";
import { getRunView, readTaskIo } from "../runs/run-read.js";
import { secretLeafWarnings } from "../runs/secret-leaf-warnings.js";
import { secretSizePreflight } from "../runs/secret-size-preflight.js";
import { slotShortWarnings } from "../runs/slot-demand.js";
import {
	planFor,
	presetSecretsToResolve,
	SECRET_PARAM_WITHHELD,
	SECRETS_WITHHELD,
	triggerInputs,
	withholdsSecrets,
} from "../runs/withheld-secrets.js";
import { allowsSecretsOnWorkbench } from "../runs/workbench-secrets.js";
import type { ProjectSecrets } from "../secrets/project-secrets.js";
import type { Sse } from "../sse/sse.js";
import type { Topics } from "../sse/topics.js";
import { isUuid } from "../util/uuid.js";
import { actorOf, sessionOf } from "./actor.js";
import { contractRoute, contractStream, submitPending } from "./contract-route.js";
import { sendError } from "./errors.js";

/** 运行（契约见 @sfly/schema 的 runsApi）：触发前预检、手动触发场景的最新版本、运行列表、查询运行状态。 */
export function registerRunRoutes(
	app: FastifyInstance,
	deps: {
		db: Db;
		hub: AgentHub;
		engine: Engine;
		orchestrations: OrchestrationStore;
		presets: PresetStore;
		preflight: Preflight;
		/** 预检里算大小、短值的警告要看运行预设引用的密钥的值（只给出个数和长度，不写出值）。 */
		projectSecrets: Pick<ProjectSecrets, "values">;
		sse: Sse;
		/** 任务进度（#10），在运行的 SSE 上以 `progress` 事件推送。 */
		progress: Topics<ProgressEvent>;
		/** 指标增量（#31），在运行的 SSE 上以 `metrics` 事件推送。 */
		metrics: Topics<MetricIncrement>;
	},
): void {
	/** 输出给客户端的运行视图：排队中的尝试带上它在等什么（Agent 此刻的状态来自注册表）。 */
	const viewOf = (runId: string) =>
		getRunView(deps.db, runId, (names, project) => agentWaits(deps.db, deps.hub, names, project));

	// 一次尝试的输入和输出的全文（运行视图里大的只给大小，在这里取）：访问检查按任务所在的项目，和任务的日志、产物是同一套。
	contractRoute(app, runsApi.taskIo, async ({ params }, reply) => {
		return (
			(await readTaskIo(deps.db, params.id)) ?? sendError(reply, 404, "not_found", "task not found")
		);
	});

	// 触发表单和预检结果：最新版本号、入口参数声明、不能触发的原因（空表示可以触发）、锁定的包版本与引用的 Agent，
	// 以及场景的运行预设（对照这次检查用的最新版本）。
	contractRoute(app, runsApi.preflight, async ({ params }, reply, request) => {
		const head = isUuid(params.id) ? await deps.orchestrations.head(params.id) : undefined;
		if (!head) return sendError(reply, 404, "not_found", "orchestration not found");
		const orchestration = await deps.orchestrations.get(params.id);
		// 包和 Agent 都按场景所在的项目找：别的项目的当作不存在（预检响应里的 `agents` 也只有本项目的）。
		const project = (await deps.orchestrations.projectOf(params.id)) ?? DEFAULT_PROJECT;
		const declarations = entryParams(head.document);
		if (orchestration?.archived_at) {
			// 不能触发：预设按存下的样子给出（和预设列表一样）。
			const presets = await deps.presets.viewsFor(params.id, declarations);
			return {
				version: head.number,
				params: [],
				problems: [{ code: "archived", message: "场景已归档，恢复后才能运行" }],
				warnings: [],
				packages: {},
				agents: [],
				presets,
			};
		}
		if (head.number === 0) {
			const presets = await deps.presets.viewsFor(params.id, declarations);
			return {
				version: 0,
				params: [],
				problems: [{ code: "no_version", message: "场景还没有保存过版本" }],
				warnings: [],
				packages: {},
				agents: [],
				presets,
			};
		}
		// 会话（没勾选「联调时可以使用项目密钥」）读预检：它触发的运行不解析 secret 参数（#497），和触发时同一个判断。
		const requester = sessionOf(request);
		const withholding = await withholdsSecrets(deps.db, requester);
		// 这个版本（响应标的版本号）的原始文档和运行预设的原始行，一次预检只读一次。这次触发实际用的东西（计划、预设值和其中的 secret、
		// 不解析拿掉了什么）由触发准入用的同一个函数算出（`triggerInputs`），下面只展示它，不另外推。
		// 结构有问题的场景，预检的阻断项已经指出，这几项不再另算，预设按存下的值对照。
		const raw = await rawScenario(deps.db, params.id, head.number);
		const planned = raw ? planRun(raw.document) : undefined;
		// 预设引用的密钥和默认值引用的密钥解出来的值只用来算大小和短值的警告（只给出个数和长度，#503）。
		const secretValues =
			raw && planned && !("errors" in planned)
				? await deps.projectSecrets.values(deps.db, project, [
						...presetSecretsToResolve(raw.presets, withholding),
						...defaultSecretNames(planFor(planned, withholding)),
					])
				: undefined;
		const triggered =
			raw && planned && !("errors" in planned) && secretValues
				? triggerInputs(planned, raw.presets, withholding, secretValues)
				: undefined;
		const inputs = triggered &&
			secretValues && { ...triggered, plan: withRefDefaults(triggered.plan, secretValues) };
		const secretSize = inputs
			? await secretSizePreflight(inputs, new ResolveBudget(TRIGGER_RESOLVE_TOTAL_BYTES))
			: { problems: [], warnings: [] };
		// 预设按这次触发用到的部分给出（不解析时去掉引用和现在声明为 secret 的值，能不能用也按它）：`stored` 里没有密钥的值。
		const presets = (raw?.presets ?? []).map((row, i) =>
			toPresetView({ ...row, ...(inputs?.presets[i]?.stored ?? {}) }, declarations),
		);
		return {
			version: head.number,
			params: declarations,
			problems: [
				...(await deps.preflight(
					deps.db,
					project,
					head.document,
					await deps.orchestrations.versionSession(params.id, head.number),
					allowsSecretsOnWorkbench({ sessionId: requester, secretsWithheld: withholding }),
				)),
				...(await secretRefUnknownProblems(deps.db, project, head.document, withholding)),
				...secretSize.problems,
				...(inputs?.withheld.problems ?? []).map((message) => ({
					code: SECRETS_WITHHELD,
					message,
				})),
			],
			warnings: [
				...preflightWarnings(head.document),
				...(orchestration
					? await runNotificationBotWarnings(deps.db, project, orchestration.run_notification.bot)
					: []),
				...(await slotShortWarnings(deps.db, project, head.document)),
				...(inputs ? secretLeafWarnings(inputs) : []),
				...secretSize.warnings,
				...(inputs?.withheld.warnings ?? []).map((message) => ({
					code: SECRET_PARAM_WITHHELD,
					message,
				})),
			],
			packages: head.document.packages,
			agents: (await referencedAgentStatus(deps.db, project, head.document)).map((agent) => ({
				...agent,
				preparing_since:
					deps.hub.preparingSince({ project, name: agent.name })?.toISOString() ?? null,
			})),
			presets,
		};
	});

	contractRoute(app, runsApi.listForOrchestration, async ({ params }, reply) => {
		const found = isUuid(params.id) ? await deps.orchestrations.get(params.id) : undefined;
		if (!found) return sendError(reply, 404, "not_found", "orchestration not found");
		return { runs: await listRuns(deps.db, found.id) };
	});

	/** 平台管理员触发、取消了运行：记下是哪个场景（场景名只为他的写多读一次）的哪次运行。 */
	const noteRun = (
		request: FastifyRequest,
		run: RunView | undefined,
		done: (of: { scenario_id: string; scenario_name: string; run_id: string }) => AdminActionDone,
	) =>
		noteAdminDone(request.access, async () => {
			if (run === undefined) return undefined;
			const scenario = await deps.orchestrations.get(run.orchestration_id);
			return done({
				scenario_id: run.orchestration_id,
				scenario_name: scenario?.name ?? run.orchestration_id,
				run_id: run.id,
			});
		});

	contractRoute(app, runsApi.trigger, async ({ params, body }, reply, request) => {
		const actor = actorOf(request);
		if (!isUuid(params.id)) return sendError(reply, 404, "not_found", "orchestration not found");
		const outcome = await deps.engine.trigger(params.id, body, actor);
		// 会话令牌用了没勾选的 Agent、可以批准（#496）：不触发，存成待批准的操作（202）。只有触发准入知道用到了哪些 Agent，
		// 所以在这里而不是访问检查里分流。
		if (
			!outcome.ok &&
			outcome.approvableAgents !== undefined &&
			request.access?.credential === "session" &&
			request.server.pendingOperations !== null
		) {
			return submitPending(
				request.server.pendingOperations,
				runsApi.trigger,
				request,
				reply,
				{ kind: "agent", reason: outcome.message, approvedAgents: outcome.approvableAgents },
				body,
			);
		}
		if (!outcome.ok) {
			return sendError(reply, outcome.status, outcome.code, outcome.message, outcome.details);
		}
		const run = await viewOf(outcome.runId);
		await noteRun(request, run, (of) => ({
			kind: "run_triggered",
			...of,
			version: run?.orchestration_version ?? 0,
		}));
		return reply.code(201).send(run);
	});

	// 运行状态的实时推送：连上时先发一条完整的运行视图，之后运行或任何节点的状态变化时再发一条（事件 run）；
	// 任务进度更新时发 progress 事件（ProgressEvent，只含这一个任务的最新进度）；
	// 执行中的任务新上报的指标点发 metrics 事件（MetricIncrement，每个任务每秒最多一条），断线期间错过的点
	// 用序列查询（GET /runs/:id/metrics/series）补齐。
	contractStream(app, deps.sse, runsApi.events, async ({ params }, open, reply, request) => {
		const runId = params.id;
		if (!isUuid(runId) || !(await viewOf(runId))) {
			return sendError(reply, 404, "not_found", "run not found");
		}
		open((stream) => {
			// 每条流同时只查询一次；查询期间又有变化时，查完再查一次（合并成最新状态）。
			let querying = false;
			let again = false;
			const push = async () => {
				if (querying) {
					again = true;
					return;
				}
				querying = true;
				try {
					do {
						again = false;
						const view = await viewOf(runId);
						if (view) stream.send("run", view);
					} while (again && !stream.closed);
				} catch (error) {
					request.log.error(error);
				} finally {
					querying = false;
				}
			};
			const unsubscribe = deps.engine.runChanges.subscribe(runId, () => void push());
			const unsubscribeProgress = deps.progress.subscribe(runId, (event) =>
				stream.send("progress", event),
			);
			const unsubscribeMetrics = deps.metrics.subscribe(runId, (event) =>
				stream.send("metrics", event),
			);
			void push();
			return () => {
				unsubscribe();
				unsubscribeProgress();
				unsubscribeMetrics();
			};
		});
		return undefined;
	});

	// 取消整个运行（#12）；运行还没结束时再次调用即强制取消。返回取消后的运行视图。
	contractRoute(app, runsApi.cancel, async ({ params }, reply, request) => {
		const actor = actorOf(request);
		if (!isUuid(params.id)) return sendError(reply, 404, "not_found", "run not found");
		const outcome = await deps.engine.cancel(params.id, actor);
		if (!outcome.ok) return sendError(reply, outcome.status, outcome.code, outcome.message);
		const run = await viewOf(params.id);
		if (!run) return sendError(reply, 404, "not_found", "run not found");
		await noteRun(request, run, (of) => ({
			kind: "run_cancelled",
			...of,
			forced: run.cancel?.forced_at != null,
		}));
		return run;
	});

	contractRoute(app, runsApi.get, async ({ params }, reply) => {
		const run = isUuid(params.id) ? await viewOf(params.id) : undefined;
		return run ?? sendError(reply, 404, "not_found", "run not found");
	});
}
