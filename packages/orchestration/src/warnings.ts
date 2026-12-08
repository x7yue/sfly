import type { StoredOrchestrationDocument } from "@sfly/schema";
import {
	type AgentInputWarning,
	agentInputWarnings,
	type NodeAgentWarning,
	nodeAgentWarnings,
} from "./agent-inputs.js";
import {
	type AnnotationWarning,
	annotationWarnings,
	isAnnotationWarning,
	type WarningShape,
} from "./annotation-warnings.js";
import { type FeishuBotWarning, feishuBotInputWarnings } from "./feishu-bots.js";
import { type InputWarning, inputWarnings } from "./inputs.js";
import { described, type MessagePart, messagePartsOf } from "./message-parts.js";
import {
	type PackageCatalog,
	packageWarnings,
	type ReferenceWarning,
	referenceWarnings,
	subflowParamWarnings,
} from "./references.js";
import { type RemovedNodeWarning, removedNodeWarnings } from "./removed-nodes.js";
import { type RunStateWarning, runStateWarnings } from "./run-state-references.js";
import { type StructureWarning, structureWarnings } from "./structure.js";
import {
	addFingerprints,
	type Fingerprint,
	fullNameOf,
	MAX_SAME_WARNINGS,
	mergedCount,
	NO_FINGERPRINT,
	printOf,
	setMergedCount,
	setPrint,
} from "./warning-limits.js";

/** 指着节点或整个场景的警告：没有 `annotation_id`，和注释框的警告（`AnnotationWarning`）区分开。 */
type NodeWarning = (
	| StructureWarning
	| ReferenceWarning
	| RunStateWarning
	| InputWarning
	| AgentInputWarning
	| NodeAgentWarning
	| FeishuBotWarning
	| RemovedNodeWarning
) & { annotation_id?: undefined };

export type OrchestrationWarning = NodeWarning | AnnotationWarning;

/** 这条警告是否阻断触发：触发前的预检要求处理完；注释框的警告只提示，不阻断（docs/SEMANTICS.md §1.6）。 */
export const blocksTrigger = (warning: WarningShape): boolean => !isAnnotationWarning(warning);

/**
 * 场景文档的全部静态检查（docs/SEMANTICS.md §1.2、§1.3、§2.4、§2.7、§7）：结构、包版本锁定、引用、`run.state` 的位置和
 * 「运行状态」类型的输入、包节点输入（必填、常量类型、
 * 「Agent」类型的常量是已注册的 Agent）、「飞书机器人」类型的常量选了已登记的飞书机器人、
 * 子流程参数映射、已移除种类的节点（ADR 0028）、注释框的成员（注释框的警告只提示，不阻断触发，见 `blocksTrigger`）。
 * 保存时作为警告返回；触发时必须全部通过。控制面和画布都调用这个函数。
 * `agents`：已注册的 Agent 名称；不知道时（例如画布还在加载）不检查包节点派发到的 Agent 和「Agent」类型的输入。
 * `feishuBots`：已登记的飞书机器人名称；不知道时不检查登记情况。
 */
export function documentWarnings(
	doc: StoredOrchestrationDocument,
	catalog: PackageCatalog,
	options: {
		agents?: ReadonlySet<string>;
		feishuBots?: ReadonlySet<string>;
		/** 检查节点派发到的 Agent 是不是本项目注册过的：只在控制面保存时，画布上不显示（先建场景、后装 Agent 是正常顺序）。 */
		nodeAgents?: boolean;
	} = {},
): OrchestrationWarning[] {
	return limitWarnings([
		...structureWarnings(doc),
		...packageWarnings(doc, catalog),
		...referenceWarnings(doc, catalog),
		...runStateWarnings(doc, catalog),
		...inputWarnings(doc, catalog),
		...(options.agents && options.nodeAgents ? nodeAgentWarnings(doc, options.agents) : []),
		...(options.agents ? agentInputWarnings(doc, catalog, options.agents) : []),
		...(options.feishuBots ? feishuBotInputWarnings(doc, catalog, options.feishuBots) : []),
		...subflowParamWarnings(doc),
		...removedNodeWarnings(doc),
		...annotationWarnings(doc),
	]);
}

/** 合并后的那一条警告文字末尾的说明。 */
const MERGED_NOTE = `（同一处的这类警告超过 ${MAX_SAME_WARNINGS} 条，这一条代表它和后面没有逐条列出的）`;

/**
 * 同一个节点（或注释框）上同一种警告最多逐条列 {@link MAX_SAME_WARNINGS} 条；超过的从第 {@link MAX_SAME_WARNINGS} + 1 条起
 * 合并成一条：位置（`node_id`、`input`、`target`、`annotation_id`）是被合并的第一条的，文字是它的文字加上
 * 一句说明（文字里的名字各段保持原样，界面照常按段显示）。种类不变，按种类或位置跳转的做法不受影响。
 * 合并后这一处正好 {@link MAX_SAME_WARNINGS} + 1 条，再过一遍不会变（刚好 {@link MAX_SAME_WARNINGS} + 1 条的本来就不合并：
 * 合并了也是 {@link MAX_SAME_WARNINGS} + 1 条）。顺序：保留的和合并后的那一条仍在原来的位置。
 */
export function limitWarnings<
	W extends {
		code: string;
		message: string;
		node_id?: string | undefined;
		annotation_id?: string | undefined;
	},
>(warnings: readonly W[]): W[] {
	// 按（种类、节点、注释框）分组。
	interface Group {
		total: number;
		seen: number;
		/** 合并掉的那些警告各代表几条（本身是合并结果的算它代表的条数）。 */
		merged: number;
		/** 合并掉的那些警告的指纹之和。 */
		print: Fingerprint;
		/** 合并后的那一条，在 `result` 里的位置。 */
		summary: number;
	}
	const groups = new Map<string, Map<string | undefined, Map<string | undefined, Group>>>();
	const groupOf = (w: W): Group => {
		let byNode = groups.get(w.code);
		if (!byNode) {
			byNode = new Map();
			groups.set(w.code, byNode);
		}
		let byAnnotation = byNode.get(w.node_id);
		if (!byAnnotation) {
			byAnnotation = new Map();
			byNode.set(w.node_id, byAnnotation);
		}
		let group = byAnnotation.get(w.annotation_id);
		if (!group) {
			group = { total: 0, seen: 0, merged: 0, print: NO_FINGERPRINT, summary: -1 };
			byAnnotation.set(w.annotation_id, group);
		}
		return group;
	};
	const found: Group[] = warnings.map((w) => {
		const group = groupOf(w);
		group.total += 1;
		return group;
	});
	const result: W[] = [];
	warnings.forEach((w, i) => {
		const group = found[i] as Group;
		// 刚好多一条的不合并（合并了也是这么多条）。
		if (group.total <= MAX_SAME_WARNINGS + 1) {
			result.push(w);
			return;
		}
		const index = group.seen;
		group.seen += 1;
		if (index < MAX_SAME_WARNINGS) {
			result.push(w);
			return;
		}
		group.merged += mergedCount(w);
		group.print = addFingerprints(group.print, printOf(w as { input?: string; target?: string }));
		if (index === MAX_SAME_WARNINGS) {
			const { message: _message, ...location } = w;
			const parts: MessagePart[] = [...messagePartsOf(w), MERGED_NOTE];
			group.summary = result.length;
			result.push(described(location, parts) as unknown as W);
		}
	});
	// 合并后的那一条代表多少条，登记在它上面（{@link mergedCount}）；要等整组数完才知道。
	for (const byNode of groups.values())
		for (const byAnnotation of byNode.values())
			for (const group of byAnnotation.values())
				if (group.summary >= 0) {
					const summary = result[group.summary] as object;
					setMergedCount(summary, group.merged);
					setPrint(summary, group.print);
				}
	return result;
}

/**
 * 全部警告的种类（运行时的名单，`documentWarnings` 可能给出的每一种）。类型上保证和 `OrchestrationWarning["code"]` 完全一致：
 * 新加一种警告而没有写进这里，编译不过；「同一条警告」的测试按这份名单逐种检查定位的字段够不够。
 */
export const DOCUMENT_WARNING_CODES = [
	"entry_count",
	"unknown_node",
	"invalid_dispatch",
	"multiple_outgoing",
	"multiple_incoming",
	"entry_incoming",
	"cycle",
	"async_without_dispatch",
	"async_multiple_dispatch",
	"subflow_not_triggered",
	"subflow_multiple_triggers",
	"subflow_name_empty",
	"subflow_name_duplicate",
	"stop_subflow_unset",
	"stop_subflow_unknown",
	"stop_subflow_before_trigger",
	"stop_subflow_out_of_scope",
	"nesting_too_deep",
	"orphan_node",
	"missing_agent",
	"timeout_out_of_range",
	"queue_timeout_out_of_range",
	"retries_out_of_range",
	"package_not_locked",
	"package_version_missing",
	"unknown_node_type",
	"reference_invalid",
	"reference_unknown_param",
	"reference_unknown_node",
	"reference_not_earlier",
	"reference_unknown_output",
	"subflow_param_unknown",
	"subflow_param_missing",
	"reference_run_state_embedded",
	"reference_run_state_misplaced",
	"input_run_state_missing",
	"input_run_state_value",
	"input_required",
	"input_type_mismatch",
	"input_not_declared",
	"agent_not_registered",
	"agent_input_not_registered",
	"agent_inputs_too_many",
	"feishu_bot_not_registered",
	"node_kind_removed",
	"annotation_unknown_node",
	"annotation_unknown_subflow",
	"annotation_no_members",
	"annotation_duplicate_member",
] as const satisfies readonly OrchestrationWarning["code"][];

type MissingCodes = Exclude<OrchestrationWarning["code"], (typeof DOCUMENT_WARNING_CODES)[number]>;
/** 名单漏了哪种警告时这里报类型错误（`MissingCodes` 不是 never）。 */
const _allCodesListed: [MissingCodes] extends [never] ? true : MissingCodes = true;
void _allCodesListed;

/** 定位一条警告的字段：种类加它指向的对象（`node_id`、`input`、`annotation_id`、`target`）。 */
export interface WarningLocation {
	code: string;
	message?: string;
	node_id?: string | undefined;
	input?: string | undefined;
	annotation_id?: string | undefined;
	target?: string | undefined;
}

/**
 * 「同一条警告」的键（#424）：种类加它指向的对象，不看文字。检查一份文档时，最新版本里有同样键的警告算「改动之前就有」。
 * 指向的对象由 `node_id`、`input`、`annotation_id` 和 `target` 共同确定；同一个节点（或注释框）上可能有两条同种警告的，
 * 都在 `target` 里写清是哪一个（引用的路径、注释框的成员、连线、选的 Agent……），见各警告的说明。
 */
export const warningIdentity = (w: WarningLocation): string =>
	JSON.stringify([
		w.code,
		w.node_id ?? null,
		w.input ?? null,
		w.annotation_id ?? null,
		w.target ?? null,
		fullNameOf(w) ?? null,
	]);
