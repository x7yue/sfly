import type { AssistantHealth, PromptCommandBody, Readiness, ReadinessProblem } from "@sfly/schema";
import { and, eq } from "drizzle-orm";
import { agentEndpoint } from "../agents/agent-endpoint.js";
import type { AgentHub } from "../agents/agent-hub.js";
import type { Clock } from "../clock.js";
import type { Db } from "../db/database.js";
import { agents } from "../db/schema.js";
import type { ProjectId } from "../projects/project-id.js";
import type { ProjectWorkbench } from "../projects/project-workbench.js";
import type { AssistantClient } from "./assistant-client.js";
import type { AssistantSetup } from "./assistant-config.js";
import { modelProblem, publicMessage } from "./assistant-failure.js";
import { type Outcome, rejected } from "./session-outcome.js";
import { SHARED_WORKDIR } from "./session-store.js";
import { capabilityAddress, type WorkbenchExposure } from "./workbench-exposure.js";

/**
 * 控制面和助手服务的事件流还没连上（刚启动、或断了正在退避重连，间隔 1 到 30 秒）时，就绪状态和新的一轮写的说明（#545）：这时开始一轮的话，
 * 助手服务发出的事件到不了控制面（持久的事件之后靠续传补回，但增量、工具输出这些不持久的就丢了），时间线上这一轮会缺东西
 * （#760 审查在离线整套里碰到过：这一轮没有工具调用）。所以事件流连上之前不开始新的一轮，就绪状态写助手服务连不上。
 */
const EVENTS_NOT_CONNECTED_MESSAGE =
	"助手服务的事件流还没有连上（控制面刚启动或正在重新连接），过几秒再试";

/**
 * 项目没有登记工作台时的就绪状态说明（`workbench_not_set`）：只说缺什么。该找谁、怎么登记由会话页按种类写
 * （`apps/web/src/lib/copy.ts` 的 `SESSION.readinessHint.workbench_not_set`：请项目管理员登记，见部署文档「登记工作台」），
 * 这里不重复一遍。
 */
const NO_WORKBENCH_MESSAGE = "没有登记工作台";

/** 助手服务的 `/health` 结果缓存多久（毫秒）：每次列出会话都问一遍太频繁；同时来的请求共用一次（见 {@link AssistantReadiness.health}）。 */
const HEALTH_TTL_MS = 5_000;

/** `/health` 最多等多久（毫秒）：助手服务接了连接却不回话时，列出会话不能跟着卡 10 秒。 */
const HEALTH_TIMEOUT_MS = 2_000;

/** 一轮交给助手服务时的工作台（Agent 名、能力端口的地址、工作区路径），票据由会话服务每一轮另签。 */
export type WorkbenchTarget = Omit<PromptCommandBody["workbench"], "ticket">;

export interface AssistantReadinessDeps {
	setup: AssistantSetup;
	/** 助手配置好了才有。 */
	client: AssistantClient | undefined;
	db: Db;
	hub: AgentHub;
	clock: Clock;
	/** 项目的工作台（Agent 的名字）：每次从库里读（`projects.workbench_agent`，`PUT /projects/:project/workbench` 登记，#549）。 */
	workbench: Pick<ProjectWorkbench, "get">;
	/** 工作台够得着的项目外 Agent（#498）：就绪状态里带上最近一次探测的结果。 */
	exposure: Pick<WorkbenchExposure, "get">;
	/**
	 * 控制面和助手服务的事件连接此刻连着没有（`AssistantConnection.connected`，没有配置助手服务时不传）：**没连上时不开始新的一轮**，
	 * 就绪状态写助手服务连不上、{@link AssistantReadiness.ready} 回 503 `assistant_unavailable`（{@link EVENTS_NOT_CONNECTED_MESSAGE}）。
	 */
	assistantConnected?: () => boolean;
	/** 助手服务的 `/health` 问不通时写日志：底层错误的原文只进这里，就绪状态里只有稳定的一句说明。 */
	log?: (message: string, error?: unknown) => void;
}

/**
 * 助手此刻能不能用（GLOSSARY「助手」）：助手服务的 `/health`（带缓存，同时来的请求共用一次）、事件连接连着没有、模型、项目登记的工作台。
 * 两种用法：列出会话和读一个会话时报给页面（{@link AssistantReadiness.get}，会话路由直接拿它），开始一轮之前挡掉起不了的
 * （{@link AssistantReadiness.ready}，会话服务的建会话、说话、开始排队的）。
 *
 * 它有自己的状态（`/health` 的缓存和正在问的那一次），依赖是单向的：不读不写会话服务交接、排队、停止的任何状态。
 * **控制面只构造一个**，路由和会话服务拿同一个：缓存和「同时来的请求共用一次」靠只有一个实例。
 */
export class AssistantReadiness {
	#health: { at: number; result: { health: AssistantHealth } | { error: string } } | undefined;
	/** 正在问的那一次 `/health`：同时来的请求等它，不各问一遍。 */
	#healthAsking: Promise<{ health: AssistantHealth } | { error: string }> | undefined;

	constructor(private readonly deps: AssistantReadinessDeps) {}

	/** 事件流此刻连着没有；没有登记「事件连接状态」的（没有配置助手服务、或测试里没给）当作连着。 */
	#eventsConnected(): boolean {
		return this.deps.assistantConnected?.() ?? true;
	}

	/**
	 * 助手服务的 `/health`（缓存 {@link HEALTH_TTL_MS}，最多等 {@link HEALTH_TIMEOUT_MS}，同时来的请求共用一次）；
	 * 连不上时是原因。
	 */
	async health(fresh = false): Promise<{ health: AssistantHealth } | { error: string }> {
		const { client, clock } = this.deps;
		if (!client) return { error: "助手没有配置" };
		const now = clock.now().getTime();
		// `fresh`：开始排队的会话之前问的是此刻的状态，不用缓存也不和别人共用一次（缓存里的「能用」可能已经过期：队首刚因为连不上失败，
		// 这条结局触发的下一次开始用的不能还是同一份缓存）。
		if (!fresh) {
			if (this.#health && now - this.#health.at < HEALTH_TTL_MS) return this.#health.result;
			if (this.#healthAsking) return this.#healthAsking;
		}
		const asking = (async () => {
			let result: { health: AssistantHealth } | { error: string };
			try {
				result = { health: await client.health(HEALTH_TIMEOUT_MS) };
			} catch (error) {
				this.deps.log?.("助手服务的 /health 没有正常回应", error);
				result = { error: publicMessage(error) };
			}
			this.#health = { at: now, result };
			return result;
		})().finally(() => {
			if (this.#healthAsking === asking) this.#healthAsking = undefined;
		});
		if (!fresh) this.#healthAsking = asking;
		return asking;
	}

	/**
	 * 工作台：能用时是这一轮的目标（Agent 名、能力端口的地址、工作区路径），不能用时是原因。`name` 是项目登记的工作台
	 * （每次从库里读，`ProjectWorkbench.get`；没有登记是 undefined）。
	 */
	async #workbench(
		project: ProjectId,
		name: string | undefined,
	): Promise<{ target: WorkbenchTarget } | { problem: ReadinessProblem }> {
		const { hub, db } = this.deps;
		if (!name) {
			return {
				problem: {
					kind: "workbench_not_set",
					message: NO_WORKBENCH_MESSAGE,
				},
			};
		}
		const [row] = await db
			.select({ disabledAt: agents.disabledAt })
			.from(agents)
			.where(and(eq(agents.projectId, project), eq(agents.name, name)));
		// 登记的工作台被停用了：停用的 Agent 连不上也不派发，写「已被停用」，不是「不在线」（项目管理员恢复它，或者换一台登记）。
		if (row?.disabledAt) {
			return {
				problem: {
					kind: "workbench_offline",
					message: `工作台 ${name} 已被停用：让项目管理员恢复它，或者登记另一台 Agent 作为工作台`,
				},
			};
		}
		const connection = hub.connection({ project, name });
		if (!connection) {
			return { problem: { kind: "workbench_offline", message: `工作台 ${name} 不在线` } };
		}
		const address = capabilityAddress(connection);
		if (address === undefined) {
			const endpoint = agentEndpoint(connection.info);
			return {
				problem: {
					kind: "workbench_offline",
					message: `工作台 ${name} 的能力端口不可用：${endpoint.unavailable_reason ?? "没有上报地址"}`,
				},
			};
		}
		return { target: { name, address, workdir: SHARED_WORKDIR } };
	}

	/**
	 * 助手此刻能不能用（每次列出会话时算一次）：没配地址或密钥、助手服务连不上（`/health` 不通）、模型没有配置或连不上
	 * （助手服务的 `/health` 里的 `model`，#548）、没有登记工作台、工作台不在线，原因都列出来；`workbench` 是登记的工作台的名字。
	 */
	async get(project: ProjectId): Promise<Readiness> {
		const { setup } = this.deps;
		const problems: ReadinessProblem[] = [];
		if (!setup.configured) {
			problems.push({ kind: "assistant_not_configured", message: `助手没有开启：${setup.reason}` });
		} else {
			const health = await this.health();
			if ("error" in health) {
				problems.push({ kind: "assistant_unreachable", message: health.error });
			} else if (!this.#eventsConnected()) {
				// `/health` 通、事件流没连上：控制面正在（重新）连接，这时开始的一轮会丢事件，见 {@link EVENTS_NOT_CONNECTED_MESSAGE}。
				problems.push({ kind: "assistant_unreachable", message: EVENTS_NOT_CONNECTED_MESSAGE });
			} else {
				const model = modelProblem(health.health.model, this.deps.clock.now().getTime());
				if (model) problems.push(model);
			}
		}
		const registered = await this.deps.workbench.get(project);
		const workbench = await this.#workbench(project, registered);
		if ("problem" in workbench) problems.push(workbench.problem);
		return {
			ready: problems.length === 0,
			problems,
			workbench: registered ?? null,
			exposure: this.deps.exposure.get(
				project,
				registered,
				registered === undefined
					? undefined
					: this.deps.hub.connection({ project, name: registered }),
			),
		};
	}

	/**
	 * 写接口的前提：助手配置好了（没配是 503 `assistant_not_configured`）、有可用的工作台（没有是 503 `assistant_unavailable`）、
	 * 模型没有问题（助手服务的 `/health` 说没有配置或连不上，是 503 `model_unavailable`，写明原因，#548）：这三种都在写任何东西之前挡掉，
	 * 不建会话、不写 `user_message`。助手服务的 `/health` 问不通时不拦：交给后面的 `prompt` 去失败，照旧报 `assistant_unavailable`。
	 */
	async ready(
		project: ProjectId,
	): Promise<Outcome<{ client: AssistantClient; target: WorkbenchTarget }>> {
		const { setup, client } = this.deps;
		if (!setup.configured || !client) {
			return rejected(
				503,
				"assistant_not_configured",
				`助手没有开启：${setup.configured ? "" : setup.reason}`,
			);
		}
		// 事件流没连上：不开始新的一轮（建会话、对空闲的会话说话、排队的轮到它都先过这里），不建会话、不写 `user_message`。
		// 说明和就绪状态一致：助手服务的 `/health` 不通时写它不通的原因（密钥不一致、连不上……），通的话才写事件流还没连上。
		if (!this.#eventsConnected()) {
			const health = await this.health();
			return rejected(
				503,
				"assistant_unavailable",
				"error" in health ? health.error : EVENTS_NOT_CONNECTED_MESSAGE,
			);
		}
		const workbench = await this.#workbench(project, await this.deps.workbench.get(project));
		if ("problem" in workbench) {
			return rejected(503, "assistant_unavailable", workbench.problem.message);
		}
		const health = await this.health();
		if (!("error" in health)) {
			const model = modelProblem(health.health.model, this.deps.clock.now().getTime());
			if (model) return rejected(503, "model_unavailable", model.message);
		}
		return { ok: true, value: { client, target: workbench.target } };
	}
}
