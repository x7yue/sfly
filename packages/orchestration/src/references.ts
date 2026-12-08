import {
	isRemovedNodeKind,
	lockedVersion,
	type NodeTypeMetadata,
	type OrchestrationNode,
	type StoredNode,
	type StoredOrchestrationDocument,
} from "@sfly/schema";
import { devRefreshHint } from "./dev-node-types.js";
import { described, type MessagePart, named, nodeNameParts, say } from "./message-parts.js";
import { findReferences } from "./reference-scan.js";
import {
	OUTPUT_PATH,
	PARAM_PATH,
	RUN_STATE_FIELD_HINT,
	RUN_STATE_FIELD_PATH,
	RUN_STATE_PATH,
} from "./reference-syntax.js";

/**
 * 引用（docs/SEMANTICS.md §2）：`${{ params.<name> }}`、`${{ nodes.<id>.outputs.<key> }}` 和 `${{ run.state }}`。
 * 这里是静态的部分（补全、保存时的检查），控制面和画布共用；派发时的解析在 resolve.ts。
 */

/** 节点类型中用到的元信息：输入 schema 生成参数表单，输出键用于补全和引用检查，声明的超时写在检查器的执行页。 */
export type NodeTypeIo = Pick<
	NodeTypeMetadata,
	"name" | "inputs" | "outputs" | "description" | "timeout"
>;

/**
 * 节点包目录：`packageKey(包名, 版本)` → 该版本的节点类型。
 * 值为 null 表示该版本不存在；没有这个键表示还不知道（例如前端还在加载），相关检查会跳过。
 */
export type PackageCatalog = ReadonlyMap<string, readonly NodeTypeIo[] | null>;

export const packageKey = (name: string, version: string) => `${name}@${version}`;

/** 内置节点的输出键（docs/SEMANTICS.md §4）。 */
export const BUILTIN_OUTPUTS: Record<Exclude<OrchestrationNode["kind"], "package">, string[]> = {
	entry: [],
	subflow_entry: [],
	async: ["chain_instance_id"],
	stop_subflow: ["status"],
};

/**
 * 包节点的节点类型：按编排锁定的版本在目录中查找。
 * null：没有锁定版本、版本不存在或版本里没有这个节点类型；undefined：目录里还没有这个版本的信息。
 */
export function nodeTypeOf(
	doc: Pick<StoredOrchestrationDocument, "packages">,
	node: { package: string; node: string },
	catalog: PackageCatalog,
): NodeTypeIo | null | undefined {
	const version = lockedVersion(doc.packages, node.package);
	if (version === undefined) return null;
	const types = catalog.get(packageKey(node.package, version));
	if (types === undefined) return undefined;
	return types?.find((t) => t.name === node.node) ?? null;
}

/**
 * 按节点查节点类型（返回值的含义同 {@link nodeTypeOf}）。目录只能按「包 + 版本」一份：同一个开发版本的包，几个节点派发到
 * 不同的 Agent 时各自的声明可能不同，画布上的引用补全要按每个节点自己的声明列输出，传这个，不要把它们并成目录里的一份。
 */
export type NodeTypeLookup = (node: {
	package: string;
	node: string;
	agent?: string | undefined;
}) => NodeTypeIo | null | undefined;

/** 目录或按节点查的函数 → 按节点查的函数（目录按编排锁定的版本查，{@link nodeTypeOf}）。 */
export function nodeTypeLookup(
	doc: Pick<StoredOrchestrationDocument, "packages">,
	types: PackageCatalog | NodeTypeLookup,
): NodeTypeLookup {
	return typeof types === "function" ? types : (node) => nodeTypeOf(doc, node, types);
}

/** 节点已声明的输出键；节点类型未知时为 undefined（不能补全，也不检查）。 */
export function declaredOutputs(
	doc: StoredOrchestrationDocument,
	node: StoredNode,
	catalog: PackageCatalog | NodeTypeLookup,
): string[] | undefined {
	// 已移除种类的节点不知道有哪些输出：不检查对它的引用，节点本身有 node_kind_removed 警告。
	if (isRemovedNodeKind(node.kind)) return undefined;
	if (node.kind !== "package") return BUILTIN_OUTPUTS[node.kind];
	const type = nodeTypeLookup(doc, catalog)(node);
	return type ? Object.keys(type.outputs.properties) : undefined;
}

/** 一个节点能看到的引用范围：本链的入口参数，以及本链上排在它前面的节点（按链上顺序）。 */
export interface ReferenceScope {
	/** 本链的起点（入口节点或子流程入口节点）；节点不在从起点开始的链上时为 undefined。 */
	start: Extract<OrchestrationNode, { kind: "entry" | "subflow_entry" }> | undefined;
	earlier: StoredNode[];
}

/** 沿链上的入线往回走到链的起点。 */
export function referenceScope(doc: StoredOrchestrationDocument, nodeId: string): ReferenceScope {
	const byId = new Map(doc.nodes.map((n) => [n.id, n]));
	const previous = new Map<string, string>();
	for (const edge of doc.edges) {
		if (edge.kind === "chain" && byId.has(edge.from) && !previous.has(edge.to)) {
			previous.set(edge.to, edge.from);
		}
	}
	const path: StoredNode[] = [];
	const seen = new Set([nodeId]);
	const self = byId.get(nodeId);
	if (self?.kind === "entry" || self?.kind === "subflow_entry") return { start: self, earlier: [] };
	for (let id = previous.get(nodeId); id !== undefined && !seen.has(id); id = previous.get(id)) {
		seen.add(id);
		const node = byId.get(id) as StoredNode;
		path.unshift(node);
		if (node.kind === "entry" || node.kind === "subflow_entry") {
			return { start: node, earlier: path };
		}
	}
	return { start: undefined, earlier: [] };
}

/**
 * 整份文档里每个节点的引用范围，一次算好（{@link referenceScope} 一次只算一个节点）：本链的起点，以及一个节点是不是排在另一个节点前面。
 * 链的前驱是唯一的（同一个节点有几条入线时取第一条），沿前驱往回走到起点；沿途重复走到自己（成环）或走不到起点的节点没有范围。
 */
export class ReferenceScopes {
	readonly #byId: Map<string, StoredNode>;
	/** 节点 → 它的起点（只有走得到起点的节点才有；起点自己的起点是它自己）。 */
	readonly #start = new Map<string, StoredNode>();
	/** 前驱树上的进出次序：`a` 是 `b` 的祖先，当且仅当 `a` 先进后出。 */
	readonly #entered = new Map<string, number>();
	readonly #left = new Map<string, number>();

	constructor(doc: Pick<StoredOrchestrationDocument, "nodes" | "edges">) {
		this.#byId = new Map(doc.nodes.map((n) => [n.id, n]));
		const children = new Map<string, string[]>();
		const previous = new Set<string>();
		for (const edge of doc.edges) {
			if (edge.kind !== "chain" || !this.#byId.has(edge.from) || previous.has(edge.to)) continue;
			previous.add(edge.to);
			const list = children.get(edge.from);
			if (list) list.push(edge.to);
			else children.set(edge.from, [edge.to]);
		}
		// 起点不往回走：从每个起点出发，沿「谁把我当前驱」往后走一遍就是它的链（树），进出次序和起点都在这一遍里记下。
		let clock = 0;
		for (const root of this.#byId.values()) {
			if (root.kind !== "entry" && root.kind !== "subflow_entry") continue;
			if (this.#entered.has(root.id)) continue;
			this.#start.set(root.id, root);
			this.#entered.set(root.id, clock++);
			const path: { id: string; next: number }[] = [{ id: root.id, next: 0 }];
			for (let top = path[0]; top; top = path[path.length - 1]) {
				const child = children.get(top.id)?.[top.next++];
				if (child === undefined) {
					this.#left.set(top.id, clock++);
					path.pop();
					continue;
				}
				// 起点不当别人的后代；已经走过的不再走（成环时回到链上的节点）。
				if (this.#entered.has(child)) continue;
				const node = this.#byId.get(child);
				if (!node || node.kind === "entry" || node.kind === "subflow_entry") continue;
				this.#start.set(child, root);
				this.#entered.set(child, clock++);
				path.push({ id: child, next: 0 });
			}
		}
	}

	/** 节点所在链的起点；节点不在从起点开始的链上时为 undefined。 */
	startOf(nodeId: string): ReferenceScope["start"] {
		return this.#start.get(nodeId) as ReferenceScope["start"];
	}

	/** `target` 是不是本链上排在 `nodeId` 前面的节点。 */
	isEarlier(target: string, nodeId: string): boolean {
		const a = this.#entered.get(target);
		const b = this.#entered.get(nodeId);
		if (a === undefined || b === undefined || target === nodeId) return false;
		return a < b && (this.#left.get(nodeId) as number) < (this.#left.get(target) as number);
	}
}

export interface ReferenceOption {
	/** 引用路径，例如 `params.url`、`nodes.a.outputs.body`。 */
	expression: string;
	/** 写进输入里的文本：`${{ <expression> }}`。 */
	text: string;
	kind: "param" | "output" | "run_state";
	/** 输出引用所属的节点。 */
	node_id?: string;
	/** 参数名或输出键。 */
	key: string;
}

export const referenceText = (expression: string) => `\${{ ${expression} }}`;

/**
 * 引用补全：本链的入口参数，以及本链上前面节点已声明的输出键；包节点还可以引用这次运行的状态（`run.state`，
 * 只能整值引用，run-state-references.ts）。
 */
export function referenceOptions(
	doc: StoredOrchestrationDocument,
	nodeId: string,
	catalog: PackageCatalog | NodeTypeLookup,
): ReferenceOption[] {
	const { start, earlier } = referenceScope(doc, nodeId);
	if (!start) return [];
	const options: ReferenceOption[] = start.params.map((p) => ({
		expression: `params.${p.name}`,
		text: referenceText(`params.${p.name}`),
		kind: "param",
		key: p.name,
	}));
	if (doc.nodes.find((n) => n.id === nodeId)?.kind === "package") {
		options.push({
			expression: "run.state",
			text: referenceText("run.state"),
			kind: "run_state",
			key: "state",
		});
	}
	for (const node of earlier) {
		for (const key of declaredOutputs(doc, node, catalog) ?? []) {
			const expression = `nodes.${node.id}.outputs.${key}`;
			options.push({
				expression,
				text: referenceText(expression),
				kind: "output",
				node_id: node.id,
				key,
			});
		}
	}
	return options;
}

// —— 静态检查（保存时只提示警告，触发时必须全部通过） ——

export type PackageWarningCode =
	| "package_not_locked"
	| "package_version_missing"
	| "unknown_node_type";

export type ReferenceWarningCode =
	| "reference_invalid"
	| "reference_unknown_param"
	| "reference_unknown_node"
	| "reference_not_earlier"
	| "reference_unknown_output";

export type SubflowParamWarningCode = "subflow_param_unknown" | "subflow_param_missing";

export interface ReferenceWarning {
	code: PackageWarningCode | ReferenceWarningCode | SubflowParamWarningCode;
	message: string;
	node_id: string;
	/** 引用所在的输入名（包节点的输入、异步任务节点的子流程参数）。 */
	input?: string;
	/** 引用的警告：是这个输入里的哪个引用（引用的路径，`${{ }}` 里面的部分）；一个输入里可能有几个。没有闭合的引用不写。 */
	target?: string;
}

/** 值里出现的全部引用路径（递归进入对象和数组）；`${{` 没有闭合时给出 null。 */
export function referencesIn(value: unknown): (string | null)[] {
	if (typeof value === "string") {
		const found = findReferences(value);
		const paths = found.map((m) => m.path);
		let rest = "";
		let at = 0;
		for (const m of found) {
			rest += value.slice(at, m.from);
			at = m.to;
		}
		rest += value.slice(at);
		return rest.includes("${{") ? [...paths, null] : paths;
	}
	if (Array.isArray(value)) return value.flatMap(referencesIn);
	if (value !== null && typeof value === "object")
		return Object.values(value).flatMap(referencesIn);
	return [];
}

/** 节点里可以写引用的值：输入名 → 值（引用检查和判断一个入口参数有没有被用到都读它）。 */
export function referableValues(node: StoredNode): [string, unknown][] {
	switch (node.kind) {
		case "package":
			return Object.entries(node.inputs);
		case "async":
			return Object.entries(node.params);
		default:
			return [];
	}
}

/** 引用检查：引用的参数要在本链入口声明，引用的节点要在本链上当前节点之前，输出键要已声明。 */
export function referenceWarnings(
	doc: StoredOrchestrationDocument,
	catalog: PackageCatalog,
): ReferenceWarning[] {
	const warnings: ReferenceWarning[] = [];
	const nodeById = new Map(doc.nodes.map((n) => [n.id, n]));
	const scopes = new ReferenceScopes(doc);
	for (const node of doc.nodes) {
		const values = referableValues(node);
		if (values.length === 0) continue;
		const start = scopes.startOf(node.id);
		const params = new Set(start?.params.map((p) => p.name) ?? []);
		for (const [input, value] of values) {
			const where = say`节点 ${nodeNameParts(node)} 的输入 ${named("input.name", input)}`;
			const warn = (code: ReferenceWarningCode, message: MessagePart[], target?: string) =>
				warnings.push(
					described(
						{
							code,

							node_id: node.id,
							input,
							...(target === undefined ? {} : { target }),
						},
						message,
					),
				);
			for (const path of referencesIn(value)) {
				if (path === null) {
					warn("reference_invalid", say`${where} 中有没有闭合的引用 \${{`);
					continue;
				}
				// run.state 的位置和类型由 run-state-references.ts 检查。
				if (RUN_STATE_PATH.test(path)) continue;
				const param = PARAM_PATH.exec(path);
				if (param) {
					const name = param[1] as string;
					if (!params.has(name)) {
						warn(
							"reference_unknown_param",
							say`${where} 引用的参数 ${named("param.name", name)} 不是本链入口声明的参数`,
							path,
						);
					}
					continue;
				}
				const output = OUTPUT_PATH.exec(path);
				if (!output) {
					warn(
						"reference_invalid",
						say`${where} 的引用 \${{ ${named("value", path)} }} 格式不对，只能写 params.<参数名>、nodes.<节点>.outputs.<输出键> 或 run.state${
							RUN_STATE_FIELD_PATH.test(path) ? `；${RUN_STATE_FIELD_HINT}` : ""
						}`,
						path,
					);
					continue;
				}
				const [, target, key] = output as unknown as [string, string, string];
				const declaredNode = nodeById.get(target);
				const targetNode =
					declaredNode && scopes.isEarlier(target, node.id) ? declaredNode : undefined;
				if (!declaredNode) {
					warn(
						"reference_unknown_node",
						say`${where} 引用了不存在的节点 ${named("node.id", target)}`,
						path,
					);
				} else if (!targetNode) {
					warn(
						"reference_not_earlier",
						say`${where} 引用的节点 ${nodeNameParts(declaredNode)} 不在本链上它的前面`,
						path,
					);
				} else {
					const declared = declaredOutputs(doc, targetNode, catalog);
					if (declared && !declared.includes(key)) {
						warn(
							"reference_unknown_output",
							say`${where} 引用的输出键 ${named("input.name", key)} 没有在节点 ${nodeNameParts(targetNode)} 的节点类型中声明${
								targetNode.kind === "package" ? devRefreshHint(doc, targetNode, "输出") : ""
							}`,
							path,
						);
					}
				}
			}
		}
	}
	return warnings;
}

/** 标准节点包 `sfly-std` 0.4.0 删除的 14 个节点（ADR 0030）：场景里还引用它们时，警告指向替换办法。 */
const REMOVED_STD_NODES: ReadonlySet<string> = new Set([
	"system_monitor",
	"process_monitor",
	"wait_port",
	"wait_file",
	"wait_log_line",
	"follow_log",
	"collect_artifacts",
	"pull_files",
	"watch_files",
	"http_request",
	"assert",
	"file_assert",
	"process_assert",
	"port_assert",
]);

/**
 * 警告里指向替换办法的那半句。开发文档「标准节点」页和 sfly-std 0.4.0 的发布说明里各抄了一份原文：
 * `std/tests/test_package.py` 逐字比对，改措辞时两处文档要一起改。
 */
const REMOVED_STD_NODE_HINT =
	"（0.4.0 起删除了：替换办法见开发文档「标准节点」页的「从 0.3.0 升级」一节）";

/** 包版本锁定检查：每个包节点都锁定到一个存在的版本，且该版本里有这个节点类型。 */
export function packageWarnings(
	doc: StoredOrchestrationDocument,
	catalog: PackageCatalog,
): ReferenceWarning[] {
	const warnings: ReferenceWarning[] = [];
	for (const node of doc.nodes) {
		if (node.kind !== "package") continue;
		const version = lockedVersion(doc.packages, node.package);
		if (version === undefined) {
			warnings.push(
				described(
					{
						code: "package_not_locked",

						node_id: node.id,
					},
					say`节点 ${nodeNameParts(node)} 的节点包 ${named("package.name", node.package)} 没有锁定版本`,
				),
			);
			continue;
		}
		const types = catalog.get(packageKey(node.package, version));
		if (types === null) {
			warnings.push(
				described(
					{
						code: "package_version_missing",

						node_id: node.id,
					},
					say`节点 ${nodeNameParts(node)} 锁定的节点包版本 ${named("package.name", node.package)}@${named("package.version", version)} 不存在`,
				),
			);
		} else if (types && !types.some((t) => t.name === node.node)) {
			warnings.push(
				described(
					{
						code: "unknown_node_type",

						node_id: node.id,
					},
					[
						...say`节点包 ${named("package.name", node.package)}@${named("package.version", version)} 中没有节点类型 ${named("package.node_type", node.node)}`,
						node.package === "sfly-std" && REMOVED_STD_NODES.has(node.node)
							? REMOVED_STD_NODE_HINT
							: "",
					],
				),
			);
		}
	}
	return warnings;
}

/** 异步任务节点的调度连线连到的子流程入口节点。 */
export function dispatchTarget(
	doc: StoredOrchestrationDocument,
	asyncNodeId: string,
): Extract<OrchestrationNode, { kind: "subflow_entry" }> | undefined {
	for (const edge of doc.edges) {
		if (edge.kind !== "dispatch" || edge.from !== asyncNodeId) continue;
		const target = doc.nodes.find((n) => n.id === edge.to);
		if (target?.kind === "subflow_entry") return target;
	}
	return undefined;
}

/**
 * 参数映射检查（docs/SEMANTICS.md §4 第 2 条）：异步任务节点只能映射它触发的子流程入口声明的参数，
 * 没有默认值的必填参数必须映射。没有连到子流程入口节点时不检查（结构警告会指出）。
 */
export function subflowParamWarnings(doc: StoredOrchestrationDocument): ReferenceWarning[] {
	const warnings: ReferenceWarning[] = [];
	for (const node of doc.nodes) {
		if (node.kind !== "async") continue;
		const subflow = dispatchTarget(doc, node.id);
		if (!subflow) continue;
		const declared = new Set(subflow.params.map((p) => p.name));
		for (const name of Object.keys(node.params)) {
			if (declared.has(name)) continue;
			warnings.push(
				described(
					{
						code: "subflow_param_unknown",

						node_id: node.id,
						input: name,
					},
					say`节点 ${nodeNameParts(node)} 映射的参数 ${named("param.name", name)} 不是子流程 ${nodeNameParts(subflow)} 声明的参数`,
				),
			);
		}
		for (const param of subflow.params) {
			// 默认值引用项目密钥（`secret_ref`，#503）的也算有默认值。
			if (
				!param.required ||
				param.default !== undefined ||
				param.secret_ref !== undefined ||
				Object.hasOwn(node.params, param.name)
			)
				continue;
			warnings.push(
				described(
					{
						code: "subflow_param_missing",

						node_id: node.id,
						input: param.name,
					},
					say`节点 ${nodeNameParts(node)} 没有映射子流程 ${nodeNameParts(subflow)} 的必填参数 ${named("param.name", param.name)}`,
				),
			);
		}
	}
	return warnings;
}
