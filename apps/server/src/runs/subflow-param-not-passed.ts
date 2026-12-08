import {
	clipText,
	limitWarnings,
	messageText,
	NAME_MAX_CHARS,
	nodeNameParts,
	PARAM_PATH,
	referableValues,
	referencesIn,
	WARNING_GENERATION_LIMIT,
} from "@sfly/orchestration";
import type { StoredNode, StoredOrchestrationDocument } from "@sfly/schema";
import { planRun } from "../engine/chain.js";
import type { PreflightProblem } from "./preflight.js";

/** 用到参数的节点最多列出几个，多出来的写个数。 */
const LISTED_NODES = 3;

/** 节点的输入里引用了本链的哪些入口参数（`${{ params.name }}`，整值或夹在文字里都算）。 */
function paramsUsedBy(node: StoredNode): Set<string> {
	const used = new Set<string>();
	for (const [, value] of referableValues(node)) {
		for (const path of referencesIn(value)) {
			const name = path === null ? undefined : PARAM_PATH.exec(path)?.[1];
			if (name !== undefined) used.add(name);
		}
	}
	return used;
}

/** 警告文字里的节点：「显示名称（节点 ID）」，名字太长的截断（和保存时的警告一样）。 */
const labelOf = (node: StoredNode): string => messageText(nodeNameParts(node));

/**
 * 异步任务节点没有给子流程的参数传值，而子流程里有节点用到了它（docs/SEMANTICS.md §6 触发前的预检，警告，不阻断触发）：
 * 没有传值又没有默认值的参数，子流程里取到的是空值（null）；节点因此失败时，从错误里看不出是上一级没有传值，
 * 要跑到那个节点才知道。子流程里没有任何地方引用这个参数时不报。
 * 只看非必填的参数：必填又没有默认值的参数没有传值，是保存时就有的 `subflow_param_missing`，预检会阻断，这里不重复。
 * 子流程自己再触发的下一层子流程也一样检查（异步任务节点把它传给下一层，算用到了它）。
 * 文档的执行计划不成立时（结构问题已经阻断触发）不检查。
 */
export function subflowParamNotPassedWarnings(
	doc: StoredOrchestrationDocument,
): PreflightProblem[] {
	const plan = planRun(doc);
	if ("errors" in plan) return [];
	const warnings: PreflightProblem[] = [];
	// 每个子流程「参数名 → 用到它的节点」（链上的顺序）。
	const usersOf = new Map<string, Map<string, StoredNode[]>>();
	const usersIn = (subflow: { entry: StoredNode; nodes: readonly StoredNode[] }) => {
		let users = usersOf.get(subflow.entry.id);
		if (!users) {
			users = new Map();
			for (const n of subflow.nodes) {
				for (const name of paramsUsedBy(n)) {
					const list = users.get(name);
					if (list) list.push(n);
					else users.set(name, [n]);
				}
			}
			usersOf.set(subflow.entry.id, users);
		}
		return users;
	};
	const clip = (name: string) => clipText(name, NAME_MAX_CHARS);
	for (const node of doc.nodes) {
		if (node.kind !== "async") continue;
		const subflow = plan.chains.get(plan.dispatch.get(node.id) ?? "");
		if (!subflow) continue;
		let found = 0;
		for (const decl of subflow.entry.params) {
			// `default: null` 和没有默认值一样：取到的是 null（fillParams）。默认值引用项目密钥的有值（#503）。
			if (
				decl.required ||
				(decl.default ?? null) !== null ||
				decl.secret_ref !== undefined ||
				Object.hasOwn(node.params, decl.name)
			)
				continue;
			const users = usersIn(subflow).get(decl.name);
			if (users === undefined) continue;
			// 同一个节点上这种警告很多时合并成一条（{@link limitWarnings}）。
			if (++found > WARNING_GENERATION_LIMIT) break;
			const listed =
				users.length > LISTED_NODES
					? `${users.slice(0, LISTED_NODES).map(labelOf).join("、")} 等 ${users.length} 个节点`
					: users.map(labelOf).join("、");
			const name = clip(decl.name);
			warnings.push({
				code: "subflow_param_not_passed",
				message: `节点 ${labelOf(node)} 没有给子流程 ${labelOf(subflow.entry)} 的参数 ${name} 传值，子流程里的节点 ${listed} 用到了它，拿到的会是空值（null）：在这个节点的参数映射里给 ${name} 传值，或者在子流程入口节点给它设默认值`,
				node_id: node.id,
			});
		}
	}
	return limitWarnings(warnings);
}
