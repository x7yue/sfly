import {
	chainMembers,
	type NodeTypeIo,
	newPackageNode,
	runStateInputs,
	type StructureDocument,
	subflowName,
} from "@sfly/orchestration";
import {
	type AgentView,
	DEV_VERSION,
	lockedVersion,
	type PackageSummary,
	withoutEdgeWhitespace,
} from "@sfly/schema";
import type { DocNode } from "#/components/canvas/flow";
import { latestVersion } from "#/lib/package-versions";
import { fixed, type TextPart, untrusted } from "#/lib/untrusted-text";
import { devNodes } from "./catalog";

/** 添加节点菜单里的一项：内置节点，或某个节点包版本里的节点类型。 */
export type AddItem =
	| { kind: "stop_subflow" }
	/** 异步任务：勾选「同时新建子流程」时带上子流程名称，一并新建子流程入口和调度连线（#187）。 */
	| { kind: "async"; subflow?: string }
	/** 子流程入口：新建时必须填写名称（docs/SEMANTICS.md §1.1）。 */
	| { kind: "subflow_entry"; name: string }
	| {
			kind: "package";
			package: string;
			version: string;
			node: string;
			title: string;
			/** 节点类型的说明（完整的）；菜单里显示第一段。 */
			description?: string;
			/**
			 * 节点类型里「运行状态」类型（`RunState`、`RunState | None`）的输入名：新节点把它们预填成
			 * `${{ run.state }}`（ADR 0031）。dev 版本由 Agent 上报的元信息算好；已发布版本的菜单摘要里没有输入 schema，
			 * 选中时由 `withRunStateInputs` 补上。没有算过时不带这一项（和 `[]` 一样不预填）。
			 */
			runStateInputs?: string[];
	  };

export type BuiltinKind = Exclude<AddItem["kind"], "package">;
export type PackageItem = Extract<AddItem, { kind: "package" }>;

export const BUILTIN_ITEMS: { kind: BuiltinKind; hint: string }[] = [
	{ kind: "async", hint: "派发一个子流程" },
	{ kind: "stop_subflow", hint: "停止本链触发的子流程" },
	{ kind: "subflow_entry", hint: "新建子流程区域" },
];

export type BuiltinItem = (typeof BUILTIN_ITEMS)[number];

/**
 * 一次添加节点的请求：新节点接在 `after` 之后，`after` 不是链尾时插在它和下一个节点 `before` 之间。
 * 场景里没有入口节点（没有主链）又没选中节点时两项都没有，新节点不连线。
 * 子流程入口只能由调度连线触发、不能接在链上，选它时不管这里，新节点不连线。
 */
export interface AddRequest {
	after?: string;
	before?: string;
}

/**
 * 添加节点（工具条「＋」、`/`，#816）接在哪里：选中了一个节点时接在它后面，否则接在主链的链尾；
 * 接的节点不是链尾时插在它和下一个节点之间（有几条链上的出线时取第一条）。调度连线不算出线。
 */
export function addRequest(doc: StructureDocument, selected: string | null): AddRequest {
	const entry = doc.nodes.find((n) => n.kind === "entry");
	const after = selected ?? (entry ? chainMembers(doc).get(entry.id)?.at(-1) : undefined);
	if (after === undefined) return {};
	const before = doc.edges.find((e) => e.kind === "chain" && e.from === after)?.to;
	return before === undefined ? { after } : { after, before };
}

/** 菜单里按节点包分组的节点类型。 */
export interface PackageGroup {
	name: string;
	version: string;
	items: PackageItem[];
}

/** 菜单项的 cmdk value，同时是「最近使用」里存的身份（只记身份，不记版本）。 */
export const builtinValue = (kind: BuiltinKind) => `builtin:${kind}`;
export const packageValue = (item: Pick<PackageItem, "package" | "node">) =>
	`package:${item.package}/${item.node}`;
export const itemValue = (item: AddItem) =>
	item.kind === "package" ? packageValue(item) : builtinValue(item.kind);

export const MAX_RECENT = 5;

export const pushRecent = (recent: readonly string[], value: string): string[] =>
	[value, ...recent.filter((v) => v !== value)].slice(0, MAX_RECENT);

/**
 * 「最近使用」在菜单里的项：存的身份到当前可以添加的内置节点与包节点里解析，已经不存在的
 * （包下架、版本里没有这个节点、有来源节点时的子流程入口）丢掉。
 */
export function recentItems(
	recent: readonly string[],
	builtins: readonly BuiltinItem[],
	groups: readonly PackageGroup[],
): { value: string; entry: BuiltinItem | PackageItem }[] {
	const known = new Map<string, BuiltinItem | PackageItem>([
		...builtins.map((b) => [builtinValue(b.kind), b] as const),
		...groups.flatMap((g) => g.items.map((item) => [packageValue(item), item] as const)),
	]);
	return recent.flatMap((value) => {
		const entry = known.get(value);
		return entry ? [{ value, entry }] : [];
	});
}

/** 输入 schema 里「运行状态」类型的输入名；Agent 上报的元信息不可信，schema 格式不对时按没有处理。 */
const runStateInputsOf = (inputs: NodeTypeIo["inputs"]): string[] =>
	typeof inputs.properties === "object" && inputs.properties !== null ? runStateInputs(inputs) : [];

/** dev 版本的节点类型（Agent 上报的元信息）：菜单项用的名称、说明，以及「运行状态」类型的输入。 */
const devItems = (agents: AgentView[], name: string) =>
	(devNodes(agents, name) ?? []).map((n) => ({
		...n,
		runStateInputs: runStateInputsOf(n.inputs),
	}));

/** 读已发布版本里一个节点类型的输入 schema；版本或节点不存在时是 undefined。 */
export type NodeInputsLoader = (item: PackageItem) => Promise<NodeTypeIo["inputs"] | undefined>;

/**
 * 补上包节点的 `runStateInputs`：已发布版本的菜单摘要（`PackageSummary`）里只有节点的名称和说明，没有输入 schema，
 * 选中节点时才去读版本的元信息（`load`）。已经知道的（dev 版本）和内置节点原样返回；读不到、读取失败时也原样返回，
 * 节点照常添加，只是不预填（缺的输入由静态检查警告）。
 */
export async function withRunStateInputs(item: AddItem, load: NodeInputsLoader): Promise<AddItem> {
	if (item.kind !== "package" || item.runStateInputs !== undefined) return item;
	const inputs = await load(item).catch(() => undefined);
	return inputs ? { ...item, runStateInputs: runStateInputsOf(inputs) } : item;
}

/**
 * 可以添加的包节点：已锁定的包用锁定的版本（dev 用 Agent 上报的元信息），其他包用最新版本（按版本号）；
 * 另外列出只有 dev 版本（从未发布、某个 Agent 以开发模式加载）的包。本场景已锁定的包排在前面，其余保持原顺序。
 */
export function packageGroups(
	packages: PackageSummary[] | undefined,
	agents: AgentView[],
	locked: Readonly<Record<string, string>>,
): PackageGroup[] {
	const groups: PackageGroup[] = [];
	const group = (
		name: string,
		version: string,
		nodes: { name: string; title?: string; description?: string; runStateInputs?: string[] }[],
	) => {
		if (nodes.length === 0) return;
		groups.push({
			name,
			version,
			items: nodes.map((n) => ({
				kind: "package",
				package: name,
				version,
				node: n.name,
				// Agent 上报的元信息没有校验过 title：不是字符串时按没写处理。
				title: typeof n.title === "string" ? n.title : n.name,
				...(n.description !== undefined && { description: n.description }),
				...(n.runStateInputs !== undefined && { runStateInputs: n.runStateInputs }),
			})),
		});
	};
	const published = new Set<string>();
	for (const pkg of packages ?? []) {
		published.add(pkg.name);
		const version = lockedVersion(locked, pkg.name) ?? latestVersion(packages, pkg.name);
		if (version === DEV_VERSION) group(pkg.name, DEV_VERSION, devItems(agents, pkg.name));
		else {
			const found = pkg.versions.find((v) => v.version === version);
			if (found) group(pkg.name, found.version, found.nodes);
		}
	}
	const devOnly = new Set(agents.flatMap((a) => a.dev_packages?.map((d) => d.name) ?? []));
	for (const name of [...devOnly].filter((n) => !published.has(n)).sort()) {
		group(name, DEV_VERSION, devItems(agents, name));
	}
	const isLocked = (g: PackageGroup) => Object.hasOwn(locked, g.name);
	return groups.sort((a, b) => Number(isLocked(b)) - Number(isLocked(a)));
}

/**
 * 新建子流程入口时填写的名称有什么问题：为空，或与已有子流程重名（按 subflowName 比较，
 * 没有名称字段的旧子流程以节点 ID 作为名称）。可以使用时返回 null。提示里的名称是成员写的，写成 {@link TextPart}
 * （显示时在名称自己的边界上处理，#714）。
 */
export function newSubflowNameProblem(
	name: string,
	doc: Pick<StructureDocument, "nodes">,
): TextPart[] | null {
	const wanted = withoutEdgeWhitespace(name);
	if (wanted === "") return [fixed`请填写子流程名称`];
	const taken = doc.nodes.find((n) => n.kind === "subflow_entry" && subflowName(n) === wanted);
	// 节点 ID 也是成员写的（只要求非空），和名称一样各自是一段。
	return taken
		? [
				fixed`子流程入口节点 `,
				untrusted(taken.id),
				fixed` 已使用名称「`,
				untrusted(wanted),
				fixed`」`,
			]
		: null;
}

/** 新节点 ID 的前缀。 */
export const idStem = (item: AddItem) =>
	item.kind === "package" ? item.node : item.kind === "subflow_entry" ? "subflow" : item.kind;

/** 新节点的初始内容。 */
export function newDocNode(item: AddItem, id: string): DocNode {
	switch (item.kind) {
		case "package":
			// 和控制面的局部编辑（加节点）同一份内容：「运行状态」类型的输入直接填好 ${{ run.state }}。
			return newPackageNode(item.package, item.node, id, item.runStateInputs);
		case "async":
			return { id, kind: "async", params: {} };
		case "subflow_entry":
			return { id, kind: "subflow_entry", name: withoutEdgeWhitespace(item.name), params: [] };
		case "stop_subflow":
			// 要停止的子流程在检查器里按名称选择（只列出合法候选）。
			return { id, kind: "stop_subflow", always: false };
	}
}
