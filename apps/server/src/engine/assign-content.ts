import type { MessageInitShape } from "@bufbuild/protobuf";
import {
	agentInputLimitProblem,
	referencedAgents as agentsInInputs,
	countReferencedAgents,
	effectiveTimeout,
	InvalidReferenceError,
	inputProblems,
	MAX_AGENT_INPUTS,
	nodeNameWithId,
	nodeRetriesProblem,
	nodeTimeoutProblem,
	ResolveBudget,
	referencedFeishuBots,
	referenceProblem,
} from "@sfly/orchestration";
import type { AssignTaskSchema } from "@sfly/proto";
import {
	DEV_VERSION,
	DiagnosticBudget,
	MAX_SERVER_MESSAGE_BYTES,
	type PackageMetadata,
	scanJson,
	TASK_TOKEN_LENGTH,
} from "@sfly/schema";
import { and, eq, inArray } from "drizzle-orm";
import type { PeerTickets } from "../agents/peer-tickets.js";
import { agentDevPackageMetadata } from "../agents/project-agents.js";
import { artifactLimitForWire } from "../artifacts/artifact-store.js";
import type { Clock } from "../clock.js";
import type { Tx } from "../db/database.js";
import { type ConnectionInfo, nodePackages } from "../db/schema.js";
import { ownProjectFirst } from "../packages/package-repository.js";
import { agentRequirementProblem } from "../packages/requires-agent.js";
import { sdkRequirementProblem } from "../packages/requires-sdk.js";
import { type ProjectId, readableProjects } from "../projects/project-id.js";
import { agentAllowed } from "../sessions/session-grants.js";
import {
	type AssignFields,
	assignTooLargeMessage,
	assignWireBytes,
	maxWireBody,
	overflowedWire,
	type WireCount,
} from "./assign-size.js";
import type { PackageNode } from "./chain.js";
import { type EarlierScope, resolveInputsIn } from "./earlier-outputs.js";
import { isAlways } from "./failures.js";
import { resolveReferencedAgents } from "./referenced-agents.js";
import type { TaskRow } from "./step.js";

/** 这次尝试派给的 Agent：名称和版本（开发版本的元信息由它上报，需要时读库）。 */
interface AssignTarget {
	name: string;
	info: Pick<ConnectionInfo, "agent_version">;
}

export interface AssignRequest {
	task: Pick<TaskRow, "id" | "attempt" | "runId">;
	/** 运行所在的项目：「Agent」类型的输入引用的 Agent 只在这个项目里找。 */
	project: ProjectId;
	node: PackageNode;
	/** 场景版本锁定的这个节点包的版本；没有锁定时为空串。 */
	packageVersion: string;
	/** 解析这个节点输入里的引用用的作用域（本链的入口参数和前面已成功节点的输出）。 */
	scope: EarlierScope;
	target: AssignTarget;
	/**
	 * 会话触发的运行可以用的 Agent（`runs.granted_agents`，#495）：「Agent」类型的输入选的 Agent 不在里面时任务以 config_error 失败。
	 * null 或不给时不限制。
	 */
	grantedAgents?: readonly string[] | null;
	/** 诊断扫描共用的额度（dispatch-queue.ts）；不给时这次检查用自己的一份。 */
	diagnostics?: DiagnosticBudget;
}

/**
 * 这次尝试派什么，或者为什么派不了：
 * - 可以：已解析的输入、「飞书机器人」类型的输入引用的机器人（调用方记在任务上），和要发给 Agent 的 AssignTask 内容。
 * - 不能：任务以 `kind` 失败（不重试）。`inputs` 是已经解析出来的输入，调用方先把它记在任务上再失败；
 *   引用没有解析出来、节点包版本不满足时还没有可记的输入，不给。
 */
export type AssignContent =
	| {
			ok: true;
			/** 整条派发消息的大小（派发前检查数出来的）。 */
			wire: WireCount;
			/** 输入处理的工作量。 */
			inputsScanWork: number;
			stringifyChars: number;
			/** 「Agent」类型输入里值非空的个数（去重前）。 */
			refItems: number;
			inputs: Record<string, unknown>;
			referencedFeishuBots: string[];
			assign: MessageInitShape<typeof AssignTaskSchema>;
	  }
	| {
			ok: false;
			kind: "config_error" | "env_error";
			message: string;
			inputs?: Record<string, unknown>;
			/** 量过输入时（不论是否带着 `inputs` 失败），输入序列化后的字节数。 */
			inputsBytes?: number;
			/** 因为消息太大失败时检查数过的大小；其它失败没有。 */
			wire?: WireCount;
			inputsScanWork?: number;
			refItems?: number;
	  };

/**
 * 解析输入、检查节点包对 SDK 和 Agent 版本的要求、按节点类型的输入 schema 校验、解析引用的 Agent，
 * 回答这次尝试的派发内容。只读：任务的状态、租约和失败都由调用方在同一个事务里写。
 */
export type AssignContentOf = (tx: Tx, request: AssignRequest) => Promise<AssignContent>;

/**
 * `urls` 是 Agent 下载节点包归档、上传任务产物的地址（Agent 通过 HTTP 访问），和每个任务的产物合计上限；
 * `tickets` 给引用的每台 Agent 签这次尝试调用它用的票据（#504）。
 */
export function createAssignContent(
	urls: {
		packageArchiveUrl: (project: string, name: string, version: string) => string;
		artifactUploadUrl: (taskId: string) => string;
		/** 每个任务的产物合计上限（字节），随任务下发给 Agent（AssignTask.artifact_limit_bytes，#477）。 */
		artifactLimitBytes: number;
	},
	tickets: { peers: Pick<PeerTickets, "forTask">; clock: Clock },
	options: {
		/** 派发前数消息大小的函数和上限；只有测试替换。 */
		wireBytes?: (assign: AssignFields, tokenBytes: number, limit: number) => WireCount;
		limit?: number;
		/** 解析输入之后（成功或失败）调用；只有测试用。 */
		afterResolve?: (budget: ResolveBudget) => void;
	} = {},
): AssignContentOf {
	const wireBytes = options.wireBytes ?? assignWireBytes;
	const limit = options.limit ?? MAX_SERVER_MESSAGE_BYTES;
	// 造这个函数时就换算（不合格的值在这里抛出，不留到派发时）：每个任务下发同一个上限。
	const artifactLimit = artifactLimitForWire(urls.artifactLimitBytes);
	return async (
		tx,
		{ task, project, node, packageVersion, scope, target, grantedAgents = null, diagnostics },
	) => {
		let inputs: Record<string, unknown>;
		const budget = new ResolveBudget(MAX_SERVER_MESSAGE_BYTES);
		try {
			inputs = resolveInputsIn(node.inputs, scope, budget);
		} catch (error) {
			if (!(error instanceof InvalidReferenceError)) throw error;
			return {
				ok: false,
				kind: "config_error",
				message: referenceProblem(`节点 ${nodeNameWithId(node)}`, error),
			};
		} finally {
			options.afterResolve?.(budget);
		}
		// 放不进一条消息的输入：任务以 config_error 失败，不记输入。
		const scan = new DiagnosticBudget(maxWireBody(limit));
		const inputsSize = scanJson(inputs, scan);
		const inputsScanWork = scan.unitsRead + scan.nodes;
		if (!inputsSize.complete) {
			const wire = overflowedWire(limit, inputsSize.bytes, 0);
			const { message } = assignTooLargeMessage({
				subject: `节点 ${nodeNameWithId(node)}`,
				inputs,
				budget: diagnostics ?? new DiagnosticBudget(2 * limit),
				lowerBound: wire.lowerBound,
				limit,
			});
			return { ok: false, kind: "config_error", message, wire, inputsScanWork };
		}

		// 包版本没有安装在 Agent 上时，Agent 按这里的地址下载并校验 sha256；控制面没有该版本时留空。
		// 只认运行所在的项目和公共项目里的版本（和保存、触发时找包是同一个范围）：别的项目里同名同版本的包和没有发布过一样，
		// 不拿它的项目、摘要、元信息构造任务（#834 审查）。
		const [archive] = await tx
			.select({
				sha256: nodePackages.sha256,
				metadata: nodePackages.metadata,
				projectId: nodePackages.projectId,
			})
			.from(nodePackages)
			.where(
				and(
					eq(nodePackages.name, node.package),
					eq(nodePackages.version, packageVersion),
					inArray(nodePackages.projectId, readableProjects(project)),
				),
			)
			.orderBy(ownProjectFirst(project))
			.limit(1);
		// 开发版本的元信息由加载它的 Agent 上报；不知道节点类型时不校验（Agent 会以 env_error 失败）。
		const metadata =
			archive?.metadata ??
			(packageVersion === DEV_VERSION
				? ((await agentDevPackageMetadata(
						tx,
						project,
						target.name,
						node.package,
					)) as PackageMetadata | null)
				: undefined);
		// 节点包需要的 SDK 比 Agent 上的新：在 Agent 上运行只会得到难以理解的错误（#79）。
		const pkg = { name: node.package, version: packageVersion };
		const self = { name: target.name, version: target.info.agent_version };
		// 节点包需要的 Agent 版本（ADR 0019）：节点所在的 Agent 在这里查，引用的 Agent 在 resolveReferencedAgents 里查。
		const versionProblem =
			metadata &&
			(sdkRequirementProblem(metadata, pkg, self) ?? agentRequirementProblem(metadata, pkg, self));
		if (versionProblem) {
			return {
				ok: false,
				kind: "env_error",
				message: versionProblem,
				inputsBytes: inputsSize.bytes,
				inputsScanWork,
			};
		}
		const type = metadata?.nodes?.find((n) => n.name === node.node);
		// 引用的 Agent 个数有上限：先于任何按引用个数建数组、查库、签票据的工作。
		const referencedItems = type ? countReferencedAgents(type.inputs, inputs, MAX_AGENT_INPUTS) : 0;
		const tooMany = agentInputLimitProblem(nodeNameWithId(node), referencedItems);
		if (tooMany !== undefined) {
			return {
				ok: false,
				kind: "config_error",
				message: tooMany,
				inputsBytes: inputsSize.bytes,
				inputsScanWork,
			};
		}
		const problems = type ? inputProblems(type.inputs, inputs, { allowNull: isAlways(node) }) : [];
		if (problems.length > 0) {
			return {
				ok: false,
				kind: "config_error",
				message: problems.join("; "),
				inputs,
				inputsBytes: inputsSize.bytes,
				inputsScanWork,
			};
		}
		// 场景里这个节点写的超时超过 uint32（升级前保存的版本里可能有，保存时已经拦了）：下发会序列化失败、
		// 拆掉这台 Agent 的连接，这个任务以配置错误失败（不重试），同一台 Agent 上的其他任务照常派发。
		const timeoutProblem = nodeTimeoutProblem(nodeNameWithId(node), node.timeout);
		if (timeoutProblem) {
			return {
				ok: false,
				kind: "config_error",
				message: timeoutProblem,
				inputs,
				inputsBytes: inputsSize.bytes,
				inputsScanWork,
			};
		}
		// 重试次数不合格的节点失败。
		const retriesProblem = nodeRetriesProblem(nodeNameWithId(node), node.retries);
		if (retriesProblem) {
			return {
				ok: false,
				kind: "config_error",
				message: retriesProblem,
				inputs,
				inputsBytes: inputsSize.bytes,
				inputsScanWork,
			};
		}
		// 会话触发的运行只能用触发时会话勾选的 Agent（#495）：「Agent」类型的输入选的（值来自前面节点的输出的，触发时查不到）
		// 按运行上的快照查，不在里面的不下发它的地址和票据，任务以配置错误失败（不重试）。
		const ungranted = type
			? agentsInInputs(type.inputs, inputs).filter((r) => !agentAllowed(grantedAgents, r.agent))
			: [];
		if (ungranted.length > 0) {
			const message = ungranted
				.map(
					(r) =>
						`这次运行是会话触发的，节点 ${nodeNameWithId(node)} 的输入 ${r.input} 选择的 Agent ${r.agent} 不在触发时会话的勾选里`,
				)
				.join("; ");
			return {
				ok: false,
				kind: "config_error",
				message: `${message}：请会话的发起人在会话页勾选它，再重新触发`,
				inputs,
				inputsBytes: inputsSize.bytes,
				inputsScanWork,
			};
		}
		// 「Agent」类型的输入引用的 Agent：必须已注册，地址和端口随任务下发（ADR 0019）。
		// 在运行所在的项目里找这些 Agent：别的项目的 Agent 和没有注册过一样，它的地址不会下发给这个任务。
		const referenced = type
			? await resolveReferencedAgents(tx, project, node.id, type.inputs, inputs, {
					metadata: metadata ?? {},
					pkg,
				})
			: { agents: [] };
		if ("problems" in referenced) {
			return {
				ok: false,
				kind: referenced.kind,
				message: referenced.problems.join("; "),
				inputs,
				inputsBytes: inputsSize.bytes,
				inputsScanWork,
			};
		}

		// 「飞书机器人」类型的输入引用的机器人名单随任务下发，也记在任务上：ctx.notify 只能发给其中的机器人（ADR 0020）。
		// 不在这里检查是否已登记：值来自前面节点的输出时派发时才知道，而通知不能成为任务失败的原因，发送时再检查。
		const bots = type
			? [...new Set(referencedFeishuBots(type.inputs, inputs).map((r) => r.bot))]
			: [];
		const timeoutSeconds = effectiveTimeout(node, type).seconds;
		const now = tickets.clock.now();
		const attempt = { id: task.id, attempt: task.attempt, timeoutSeconds };
		const referencedAgents = referenced.agents.map((agent) => ({
			...agent,
			ticket: tickets.peers.forTask(attempt, project, target.name, agent.name ?? "", now),
		}));
		const tooLarge = (wire: WireCount): AssignContent => {
			const { message } = assignTooLargeMessage({
				subject: `节点 ${nodeNameWithId(node)}`,
				inputs,
				budget: diagnostics ?? new DiagnosticBudget(2 * limit),
				lowerBound: wire.lowerBound,
				limit,
			});
			return {
				ok: false,
				kind: "config_error",
				message,
				wire,
				inputsScanWork,
				refItems: referencedItems,
			};
		};
		const inputsJson = JSON.stringify(inputs);
		const assign: AssignFields = {
			taskId: task.id,
			attempt: task.attempt,
			package: node.package,
			packageVersion,
			node: node.node,
			inputsJson,
			// 场景里这个节点写的 → 节点类型声明的 → 平台默认的 1 小时（docs/SEMANTICS.md §3.3）。
			timeoutSeconds,
			runId: task.runId,
			nodeId: node.id,
			packageSha256: archive?.sha256 ?? "",
			packageUrl: archive
				? urls.packageArchiveUrl(archive.projectId, node.package, packageVersion)
				: "",
			artifactUploadUrl: urls.artifactUploadUrl(task.id),
			artifactLimitBytes: artifactLimit,
			referencedAgents,
			referencedFeishuBots: bots,
		};
		// 整条消息超过 Agent 一次能收的大小：不派发，任务以 config_error 失败（不重试、不记输入）。
		const wire = wireBytes(assign, TASK_TOKEN_LENGTH, limit);
		if (wire.overflow) return tooLarge(wire);
		return {
			ok: true,
			wire,
			inputsScanWork,
			stringifyChars: inputsJson.length,
			refItems: referencedItems,
			inputs,
			referencedFeishuBots: bots,
			assign,
		};
	};
}
