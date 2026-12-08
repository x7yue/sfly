import {
	agentInputLimitProblem,
	agentInputs,
	blocksTrigger,
	clipText,
	countAgentInputs,
	feishuBotInputs,
	limitWarnings,
	MAX_AGENT_INPUTS,
	NAME_MAX_CHARS,
	nodeNameText,
	type ResolveBudget,
	referencedAgents,
	referencesIn,
} from "@sfly/orchestration";
import {
	lockedVersion,
	type PackageMetadata,
	type StoredOrchestrationDocument,
} from "@sfly/schema";
import { agentStates } from "../agents/project-agents.js";
import type { Db, Tx } from "../db/database.js";
import { agentFor, type PackageNode, planRun, type RunPlan } from "../engine/chain.js";
import { type AgentReference, checkReferencedAgents } from "../engine/referenced-agents.js";
import { otherVersionsInUse, versionInUseMessage } from "../engine/version-conflict.js";
import { type BotToCheck, checkFeishuBots } from "../feishu/bot-checks.js";
import { devNodeTypes } from "../orchestrations/dev-node-types.js";
import { checkDocument } from "../orchestrations/document-checks.js";
import { nodeTypeNamed } from "../packages/node-type-index.js";
import { controlPlaneAgentProblem } from "../packages/requires-agent.js";
import { controlPlaneSdkProblem } from "../packages/requires-sdk.js";
import type { ProjectId } from "../projects/project-id.js";
import { workbenchOf } from "../projects/project-workbench.js";
import { asStoredJson } from "../util/jsonb.js";
import { checkDevPackagesLoaded } from "./dev-package-loaded.js";
import { knownParams, resolved, secretTexts } from "./known-params.js";
import { lockedPackages } from "./locked-packages.js";
import { type ParamOrigins, paramInputTypeProblems } from "./param-input-type.js";
import { fixedSecretSizeProblem, secretSizeProblem } from "./secret-size.js";
import { subflowParamNotPassedWarnings } from "./subflow-param-not-passed.js";
import { workbenchSecretProblems } from "./workbench-secrets.js";

/**
 * 不能触发的一个原因；code 与保存时的警告一致（含「Agent」类型的输入选的 Agent 没有注册过的
 * `agent_input_not_registered`，「飞书机器人」类型的输入选的机器人没有登记的
 * `feishu_bot_not_registered`，场景里还有已移除种类的节点的 `node_kind_removed`），另有 `agent_not_registered`、节点派发到的 Agent 已被停用的 `agent_disabled`、`not_supported`、`sdk_version_unsatisfied`、
 * `agent_version_unsatisfied`、开发版本没有在节点派发到的在线 Agent 上加载的 `dev_package_not_loaded`
 * （dev-package-loaded.ts）、节点派发到的 Agent 上同一个节点包的另一个版本正在执行的 `package_version_in_use`（{@link versionsInUseProblems}），以及触发时入口参数的值接到类型不符的输入的 `param_input_type_mismatch`（param-input-type.ts）。
 * 预检的警告（不阻断触发，{@link preflightWarnings}）也是这个结构。
 */
export interface PreflightProblem {
	code: string;
	message: string;
	node_id?: string;
	/** `secret_params_too_large` 的警告说的是哪一组值：默认值，或某个运行预设（触发表单只显示和当前选择有关的那一条）。 */
	origin?: { kind: "defaults"; preset_ids: string[] } | { kind: "preset"; preset_id: string };
}

/**
 * 预检读哪个数据库由调用方传：触发准入（trigger-admission.ts）在事务里调用，传事务对象（#380：预检另从连接池取连接，会和等锁的写入互相等死）。
 * `project` 是场景所在的项目：包（本项目的和公共项目的）和 Agent（只有本项目的）都在这个范围里找，别的项目的当作不存在。
 * 预检和参数检查读库都是一条接一条地执行，不并发。`session` 是这个场景版本属于的会话（`orchestration_versions.session_id`）：
 * 锁定的会话构建只在是这个会话的、会话没结束时找得到（#795），不属于会话的是 null。
 */
export type Preflight = (
	db: Db | Tx,
	project: ProjectId,
	doc: StoredOrchestrationDocument,
	session: string | null,
	/** 能不能把带 secret 值的任务派到工作台（#497）：勾选了「联调时可以使用项目密钥」的会话触发（或读预检）时为 true。 */
	secretsOnWorkbench: boolean,
) => Promise<PreflightProblem[]>;

/** 文档锁定的节点包版本的元信息，再加上锁定开发版本的包的节点类型（节点派发到的 Agent 上报的，不知道的不在里面）。 */
async function withDevNodeTypes(
	db: Db | Tx,
	project: ProjectId,
	doc: StoredOrchestrationDocument,
	locked: ReadonlyMap<string, PackageMetadata>,
): Promise<ReadonlyMap<string, Pick<PackageMetadata, "nodes">>> {
	const merged = new Map<string, Pick<PackageMetadata, "nodes">>(locked);
	for (const [name, nodes] of await devNodeTypes(db, project, doc)) {
		merged.set(name, { nodes: nodes as PackageMetadata["nodes"] });
	}
	return merged;
}

/**
 * 文档里各节点包的节点类型：锁定版本的元信息，加上锁定开发版本的包由 Agent 上报的节点类型（不知道的不在里面）。
 * 会话勾选的 Agent 的准入（`granted-agents.ts`）据此找「Agent」类型的输入。
 */
export async function nodeTypesOf(
	db: Db | Tx,
	project: ProjectId,
	doc: StoredOrchestrationDocument,
	session: string | null,
): Promise<ReadonlyMap<string, Pick<PackageMetadata, "nodes">>> {
	return withDevNodeTypes(db, project, doc, await lockedPackages(db, project, doc, session));
}

/**
 * 触发前的预检（docs/SEMANTICS.md §6）：结构、包版本锁定、引用、输入的静态检查全部通过
 * （「Agent」类型的输入的常量是已注册的 Agent，「飞书机器人」类型的输入的常量是已登记的机器人），
 * 包节点派发到的 Agent 都已注册、没有被停用（不要求在线），
 * 锁定开发版本的节点派发到的在线 Agent 已经加载了它（{@link checkDevPackagesLoaded}，不在线的 Agent 不知道它加载了什么，不阻断），
 * 且控制面版本满足节点包需要的 SDK 版本（#79），节点所在的 Agent 和「Agent」类型的输入引用的 Agent 满足
 * 节点包需要的 Agent 版本（ADR 0019，见 requires-agent.ts）。
 * 返回全部不能触发的原因，空数组表示可以触发。未保存的草稿只存在于浏览器，由画布在触发前检查。
 *
 * 比较的是控制面版本 `version` 而不是 Agent 记录里的版本：只给与控制面版本一致的 Agent 派任务（ADR 0014），
 * 记录里版本不同的 Agent 会先自更新到这个版本，所以 Agent 执行任务时的 SDK 版本就是控制面版本；提示也如实这样写。
 */
export function createPreflight(deps: {
	version: string;
	/** 现在的控制面时间：说明里写正在执行的运行已经跑了多久。 */
	now: () => Date;
	/** 运行的链接（控制台里的运行页）。 */
	runLink: (project: string, runId: string) => string;
}): Preflight {
	return async (db, project, doc, session, secretsOnWorkbench) => {
		// 注释框的警告只提示，不阻断触发（docs/SEMANTICS.md §1.6）。
		const problems: PreflightProblem[] = (await checkDocument(db, project, doc, session))
			.filter(blocksTrigger)
			.map((w) => ({
				code: w.code,
				message: w.message,
				...(w.node_id ? { node_id: w.node_id } : {}),
			}));

		const wanted = new Map<string, string>();
		for (const node of doc.nodes) {
			if (node.kind !== "package") continue;
			const agent = agentFor(doc, node);
			if (agent) wanted.set(node.id, agent);
		}
		const names = [...new Set(wanted.values())];
		// 已登记的（含停用的）：停用的 Agent 连不上、不参与派发，预检要说清楚；别的项目的 Agent 和不存在一样（ADR 0029）。
		const known = new Map(
			(await agentStates(db, project, names)).map((r) => [r.name, r.disabledAt !== null]),
		);
		const nodeById = new Map(doc.nodes.map((n) => [n.id, n]));
		for (const [nodeId, agent] of wanted) {
			const disabled = known.get(agent);
			// 没有注册过的由文档的静态检查（`agent_not_registered`，上面的 checkDocument）指出，这里只补停用的。
			if (disabled !== true) continue;
			const node = nodeById.get(nodeId);
			const shown = node ? nodeNameText(node) : nodeId;
			// 停用的 Agent 连不上、不参与派发（ADR 0029「迁移与过渡」）：触发了任务也只会排到超时，不如在这里说清楚。
			problems.push({
				code: "agent_disabled",
				message: `节点 ${shown} 派发到的 Agent ${clipText(agent, NAME_MAX_CHARS)} 已被停用：让项目管理员恢复它，或把节点换到别的 Agent`,
				node_id: nodeId,
			});
		}
		problems.push(...(await checkDevPackagesLoaded(db, project, doc)));
		problems.push(...(await versionsInUseProblems(db, project, doc, wanted, deps)));
		const workbench = secretsOnWorkbench ? undefined : await workbenchOf(db, project);
		if (workbench !== undefined) problems.push(...workbenchSecretProblems(doc, wanted, workbench));

		const locked = await lockedPackages(db, project, doc, session);
		// 「Agent」类型的输入的常量；引用入口参数的在触发时按实际值检查（createParamsCheck）。
		const constants: AgentReference[] = [];
		// SDK 版本的结论只和包有关。
		const sdkProblems = new Map<string, string | undefined>();
		// 控制面版本不满足包要求的 Agent 版本时，说明里带节点所在的 Agent 名。
		const agentProblems = new Map<string, string | undefined>();
		for (const node of doc.nodes) {
			if (node.kind !== "package" || !wanted.has(node.id)) continue;
			const metadata = locked.get(node.package);
			if (!metadata) continue;
			const pkg = { name: node.package, version: doc.packages[node.package] ?? "" };
			if (!sdkProblems.has(node.package)) {
				sdkProblems.set(node.package, controlPlaneSdkProblem(metadata, pkg, deps.version));
			}
			const sdk = sdkProblems.get(node.package);
			if (sdk) {
				problems.push({
					code: "sdk_version_unsatisfied",
					message: `节点 ${nodeNameText(node)}：${sdk}`,
					node_id: node.id,
				});
			}
			const agentName = clipText(wanted.get(node.id) ?? "", NAME_MAX_CHARS);
			const agentKey = JSON.stringify([node.package, agentName]);
			if (!agentProblems.has(agentKey)) {
				agentProblems.set(
					agentKey,
					controlPlaneAgentProblem(metadata, pkg, agentName, deps.version),
				);
			}
			const own = agentProblems.get(agentKey);
			if (own) {
				problems.push({
					code: "agent_version_unsatisfied",
					message: `节点 ${nodeNameText(node)}：${own}`,
					node_id: node.id,
				});
			}
			const type = nodeTypeNamed(metadata.nodes, node.node);
			if (!type || metadata.requires_agent === undefined) continue;
			if (countAgentInputs(type.inputs, MAX_AGENT_INPUTS) > MAX_AGENT_INPUTS) continue;
			for (const { input, agent } of referencedAgents(type.inputs, node.inputs)) {
				if (referencesIn(agent).length > 0) continue;
				constants.push({
					nodeId: node.id,
					node: nodeNameText(node),
					input,
					agent,
					requirement: { metadata, pkg },
				});
			}
		}
		// 没有注册过的常量已经由静态检查（agent_input_not_registered）指出，这里只看版本。
		const referenced = await checkReferencedAgents(db, project, constants);
		problems.push(...referenced.problems.filter((p) => p.code === "agent_version_unsatisfied"));

		// 执行计划的检查（单链、节点种类受支持、调度目标等）。
		if (problems.length === 0) {
			const plan = planRun(doc);
			if ("errors" in plan) {
				for (const message of plan.errors) problems.push({ code: "not_supported", message });
			}
		}
		// 同一个节点上同一种问题很多时，逐条列到上限，其余合并成一条（和保存时的警告同一个规则）。
		return limitWarnings(problems);
	};
}

/**
 * 包节点派发到的 Agent 上，同一个节点包的另一个版本正在执行（准备中、执行中的任务，`engine/version-conflict.ts`）：装上这个版本
 * 会换掉正在执行的代码，阻断触发（#449）。每台 Agent 上的每个节点包一条，指到用它的第一个节点；不看 Agent 在不在线，
 * 只看控制面的任务记录。
 */
async function versionsInUseProblems(
	db: Db | Tx,
	project: ProjectId,
	doc: StoredOrchestrationDocument,
	wanted: ReadonlyMap<string, string>,
	deps: { now: () => Date; runLink: (project: string, runId: string) => string },
): Promise<PreflightProblem[]> {
	const first = new Map<string, { node: PackageNode; agent: string }>();
	for (const node of doc.nodes) {
		const agent = wanted.get(node.id);
		if (node.kind !== "package" || agent === undefined) continue;
		const key = JSON.stringify([agent, node.package]);
		if (!first.has(key)) first.set(key, { node, agent });
	}
	const problems: PreflightProblem[] = [];
	for (const { node, agent } of first.values()) {
		const version = lockedVersion(doc.packages, node.package);
		if (version === undefined) continue;
		const inUse = await otherVersionsInUse(db, { project, name: agent }, node.package, version);
		if (inUse.length === 0) continue;
		problems.push({
			code: "package_version_in_use",
			message: versionInUseMessage(node, version, agent, inUse, {
				now: deps.now(),
				runLink: deps.runLink,
			}),
			node_id: node.id,
		});
	}
	return problems;
}

/**
 * 触发前预检的警告（docs/SEMANTICS.md §6）：不阻断触发，但配置很可能不是作者想要的，要跑到那个节点才会失败。
 * 和 {@link Preflight} 的问题同一个结构，只看文档，不读库；预检接口（`GET /orchestrations/:id/preflight`）的 `warnings`，
 * 控制台的触发对话框和 `sfly run start` 都读它。
 */
export function preflightWarnings(doc: StoredOrchestrationDocument): PreflightProblem[] {
	return [...subflowParamNotPassedWarnings(doc)];
}

/** 触发时按入口参数的实际值做的检查（{@link createParamsCheck}）。 */
export type ParamsCheck = (
	db: Db | Tx,
	project: ProjectId,
	doc: StoredOrchestrationDocument,
	session: string | null,
	plan: RunPlan,
	params: Record<string, unknown>,
	origins: ParamOrigins,
	budget: ResolveBudget,
) => Promise<PreflightProblem[]>;

/**
 * 触发时按入口参数的实际值检查：「Agent」类型的输入引用入口参数时，取到的 Agent 必须已注册（不要求在线），
 * 版本满足节点包需要的 Agent 版本（`requires_agent`，{@link checkReferencedAgents}）；
 * 「飞书机器人」类型的输入引用入口参数的机器人，取到的必须是已登记的飞书机器人（{@link checkFeishuBots}）。
 * 整个引用入口参数的节点输入，值（触发时给的值、运行预设里的值、默认值，子流程里是异步任务节点传入的值）
 * 的类型要符合输入的类型，判断和派发时是同一个（{@link paramInputTypeProblems}）；
 * 锁定开发版本的节点按它派发到的 Agent 上报的元信息检查（{@link devNodeTypes}，不知道时跳过）。
 * 主链和子流程都检查（{@link knownParams}）；引用了前面节点输出的值要到派发时才知道，这里跳过。
 */
export function createParamsCheck(): ParamsCheck {
	return async (db, project, doc, session, plan, params, origins, budget) => {
		const locked = await lockedPackages(db, project, doc, session);
		const wanted: AgentReference[] = [];
		const limitProblems: PreflightProblem[] = [];
		const bots: BotToCheck[] = [];
		// 触发时请求体里的值是请求体的样子，运行里从库里读回来的是 jsonb 的样子（对象的键重新排过）：算大小之前先变成库里读回来的样子，
		// 触发时算的和运行里算的才是同一份值（#632）。预设、默认值、常量本来就是从库里读的。
		const chains = knownParams(plan, asStoredJson(params) as Record<string, unknown>, budget);
		// 问题的说明里写出的值取自 secret 参数时打码（调用方给的值同样）：触发时的报错不回显 secret 的值。
		const secrets = secretTexts(chains);
		const shownOf = (value: string) => secrets.mask(value);
		for (const { chain, params: known, source } of chains) {
			for (const node of chain.nodes) {
				if (node.kind !== "package") continue;
				const metadata = locked.get(node.package);
				const type = metadata && nodeTypeNamed(metadata.nodes, node.node);
				if (!metadata || !type) continue;
				const tooMany = agentInputLimitProblem(
					nodeNameText(node),
					countAgentInputs(type.inputs, MAX_AGENT_INPUTS),
				);
				if (tooMany !== undefined) {
					limitProblems.push({ code: "agent_inputs_too_many", message: tooMany, node_id: node.id });
				}
				const requirement = {
					metadata,
					pkg: { name: node.package, version: doc.packages[node.package] ?? "" },
				};
				for (const input of tooMany === undefined ? agentInputs(type.inputs) : []) {
					const value = node.inputs[input];
					if (typeof value !== "string" || referencesIn(value).length === 0) continue;
					const agent = resolved(value, known, budget);
					if (typeof agent === "string" && agent !== "")
						wanted.push({
							nodeId: node.id,
							node: nodeNameText(node),
							input,
							agent,
							shown: shownOf(agent),
							requirement,
							source,
						});
				}
				for (const input of feishuBotInputs(type.inputs)) {
					const value = node.inputs[input];
					if (typeof value !== "string" || referencesIn(value).length === 0) continue;
					const bot = resolved(value, known, budget);
					if (typeof bot === "string" && bot !== "")
						bots.push({
							nodeId: node.id,
							node: nodeNameText(node),
							input,
							bot,
							shown: shownOf(bot),
							source,
						});
				}
			}
		}
		// 触发时改不了的值（子流程里的常量、子流程自己的默认值）自己就超限：怎么触发都被拒，说明里指出要改场景；
		// 否则看这次触发的全部值。
		const tooLarge =
			fixedSecretSizeProblem(plan, budget) ??
			secretSizeProblem(chains, { kind: "trigger" }, secrets);
		// 同一个节点上同一种问题很多时，逐条列到上限，其余合并成一条（和保存时的警告、预检的问题同一个规则）。
		return limitWarnings([
			...limitProblems,
			...(await checkReferencedAgents(db, project, wanted)).problems,
			...(await checkFeishuBots(db, project, bots)),
			...paramInputTypeProblems(
				plan.main,
				chains,
				await withDevNodeTypes(db, project, doc, locked),
				origins,
				budget,
			),
			...(tooLarge ? [tooLarge] : []),
		]);
	};
}
