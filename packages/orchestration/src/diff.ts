import {
	ANNOTATION_DEFAULT_COLOR,
	keepRemovedNodeConfig,
	StoredOrchestrationDocument,
	withoutEdgeWhitespace,
	withoutRemovedFields,
} from "@sfly/schema";

/**
 * 两份场景文档的差异：用于保存冲突时对比本地修改与最新版本、对比任意两个历史版本。
 * 只列出差异，不做合并。节点、注释框按 ID 对应，连线按（起点、终点、种类）对应。
 */

/**
 * 可以参与比较的文档：已保存的场景文档或画布草稿（输入形态，省略的字段按默认值比较）。
 * 类型故意放宽，草稿编辑到一半不完全合法时也能比较。
 */
export interface DiffableDocument {
	default_agent?: string | undefined;
	nodes: readonly ({ readonly id: string; readonly kind: string } & object)[];
	edges?: readonly DiffEdge[];
	packages?: Readonly<Record<string, string>>;
	annotations?: readonly ({ readonly id: string; readonly title: string } & object)[];
}

/**
 * 一项变化是哪一种字段（#714）：差异这一层知道自己在比哪个结构字段，在这里定下来，显示层按它选单行还是多行、怎么写，
 * 不再从 `path` 字符串或值的形状猜（包名、输入键是成员或节点包起的名字，可以就叫 `note`、`type`）。
 *
 * - `name`：单行的名字——节点的显示名称、子流程的名称、注释框的标题；
 * - `text`：多行的正文——节点、注释框的备注；
 * - `input`：包节点一个输入的值（`key` 是输入键，节点包声明的）；值是任意 JSON，字符串可以多行；
 * - `param_mapping`：异步任务节点传给子流程的一个参数（`key` 是子流程的参数名），值是表达式；
 * - `package_version`：锁定的节点包版本（`key` 是包名）；
 * - `param`：整条入口参数声明新增或删除（`key` 是参数名）；`param_item`：两边都有的入口参数改了的一项（`key` 参数名，`item` 哪一项）；
 * - `agent`：默认 Agent、节点的 Agent；`seconds`：超时、排队超时（秒数）；
 * - `members`：注释框的成员节点、成员子流程（节点 ID 的列表）；`color`：注释框的颜色；
 * - `other`：其余的字段（节点包、节点类型、always、要停止的子流程……），显示时按最严的处理（单行、不可信）。
 */
export type FieldKind =
	| "name"
	| "text"
	| "input"
	| "param_mapping"
	| "package_version"
	| "param"
	| "param_item"
	| "agent"
	| "seconds"
	| "members"
	| "color"
	| "other";

/** 一项字段的变化；before/after 为 undefined 表示该项不存在。 */
export interface FieldChange {
	/** 例如 `default_agent`、`packages.http`、`agent`、`inputs.url`、`params.url`（新增、删除的入口参数）、`params.url.default`（两边都有的入口参数改了的字段）。只是给人看、给命令行用的写法：显示时按 {@link kind}。 */
	path: string;
	/** 哪一种字段，见 {@link FieldKind}。 */
	kind: FieldKind;
	/** 动态的键（输入键、包名、参数名），不拼进路径去猜：`input`、`param_mapping`、`package_version`、`param`、`param_item` 有。 */
	key?: string;
	/** `param_item` 改的是入口参数声明的哪一项（`description`、`default`……）。 */
	item?: string;
	before: unknown;
	after: unknown;
}

/** 节点上直接的字段（不是 `inputs`、`params`）是哪一种。 */
const NODE_FIELD_KIND: Readonly<Record<string, FieldKind>> = {
	display_name: "name",
	name: "name",
	note: "text",
	agent: "agent",
	timeout: "seconds",
	queue_timeout: "seconds",
};

/** 注释框的字段是哪一种。 */
const ANNOTATION_FIELD_KIND: Readonly<Record<string, FieldKind>> = {
	title: "name",
	note: "text",
	nodes: "members",
	subflows: "members",
	color: "color",
};

export interface NodeRef {
	id: string;
	kind: string;
	/** 显示名称（去掉首尾空白）；子流程入口节点是子流程名称。没有、只有空白或就是节点 ID 时不写这个字段。 */
	display_name?: string;
}

export interface NodeChange extends NodeRef {
	changes: FieldChange[];
}

export interface DiffEdge {
	readonly from: string;
	readonly to: string;
	readonly kind: string;
}

export interface AnnotationRef {
	id: string;
	title: string;
}

/** 两边都有的注释框改了什么：`title`、`note`、`nodes`（成员节点）、`subflows`（成员子流程）。 */
export interface AnnotationChange extends AnnotationRef {
	changes: FieldChange[];
}

export interface DocumentDiff {
	/** 编排级设置：默认 Agent、锁定的包版本。 */
	settings: FieldChange[];
	nodes: { added: NodeRef[]; removed: NodeRef[]; changed: NodeChange[] };
	edges: { added: DiffEdge[]; removed: DiffEdge[] };
	/** 两边都有、只是位置变了的节点 ID（布局也是版本内容）。 */
	moved: string[];
	/** 注释框（标题是修改后的）。 */
	annotations: { added: AnnotationRef[]; removed: AnnotationRef[]; changed: AnnotationChange[] };
}

type Node = Record<string, unknown> & { id: string; kind: string };
type NormalAnnotation = Record<string, unknown> & AnnotationRef;
interface NormalDoc {
	default_agent?: unknown;
	nodes: Node[];
	edges: DiffEdge[];
	packages: Record<string, unknown>;
	annotations: NormalAnnotation[];
}

/** 注释框不写颜色就是灰色（ADR 0025）：写了 gray 和不写按同一种比较。 */
const withDefaultColor = (a: NormalAnnotation): NormalAnnotation =>
	a.color === ANNOTATION_DEFAULT_COLOR ? { ...a, color: undefined } : a;

/**
 * 补齐默认值；文档不完全合法（例如编辑到一半的草稿）时按原样比较。升级前保存的文档里已移除的顶层字段（便签）先去掉，不参与比较。已移除种类的节点（ADR 0028）解析时会丢掉
 * 它们共有字段之外的配置，这里放回去：两个历史版本之间它们的配置差别照常能看到。
 */
function normalize(input: DiffableDocument): NormalDoc {
	const doc = withoutRemovedFields(input);
	const parsed = StoredOrchestrationDocument.safeParse(doc);
	const d = (parsed.success ? keepRemovedNodeConfig(parsed.data, doc) : doc) as Partial<NormalDoc>;
	return {
		default_agent: d.default_agent,
		nodes: d.nodes ?? [],
		edges: [...(d.edges ?? [])],
		packages: d.packages ?? {},
		annotations: (d.annotations ?? []).map(withDefaultColor),
	};
}

/**
 * 按键取字段的值，只认对象自己的键：没有这个键的一侧是 `undefined`。
 * 直接写 `record[key]` 时，`toString`、`constructor` 这样和对象原型同名的键（旧版本、草稿里多出来的字段、
 * 输入键、包名）在没有它的一侧会读到原型上的函数，只在一侧存在的字段就不算新增、删除。
 */
const own = (record: object, key: string): unknown =>
	Object.hasOwn(record, key) ? (record as Record<string, unknown>)[key] : undefined;

function equal(left: unknown, right: unknown): boolean {
	// 待比的一对，逐对处理。
	const todo: [unknown, unknown][] = [[left, right]];
	while (todo.length > 0) {
		const [a, b] = todo.pop() as [unknown, unknown];
		if (a === b) continue;
		if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
		if (Array.isArray(a) !== Array.isArray(b)) return false;
		const ka = Object.keys(a).filter((k) => own(a, k) !== undefined);
		const kb = Object.keys(b).filter((k) => own(b, k) !== undefined);
		if (ka.length !== kb.length) return false;
		for (const k of ka) todo.push([own(a, k), own(b, k)]);
	}
	return true;
}

/** 按键比较两个记录，键的顺序：先 before 中的，再 after 新增的；`kind` 是这些键的值是哪一种字段，键记在 `key`。 */
function recordChanges(
	prefix: string,
	kind: FieldKind,
	before: Record<string, unknown>,
	after: Record<string, unknown>,
): FieldChange[] {
	const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
	return keys
		.filter((k) => !equal(own(before, k), own(after, k)))
		.map((k) => ({
			path: `${prefix}${k}`,
			kind,
			key: k,
			before: own(before, k),
			after: own(after, k),
		}));
}

const asRecord = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

/** 入口 / 子流程入口的参数声明数组按参数名对应。 */
const paramsByName = (value: unknown): Record<string, unknown> =>
	Array.isArray(value)
		? Object.fromEntries(
				value.map((p, i) => [typeof p?.name === "string" ? p.name : `#${i}`, p] as const),
			)
		: {};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 入口参数声明的变化：两边都有的参数逐个字段比较，只写变了的字段（`params.<参数名>.<字段>`，例如只去掉了默认值时
 * 是 `params.token.default`），不把整条声明划掉再写一遍（#341）；新增、删除的参数整条写（`params.<参数名>`）。
 */
function paramChanges(
	before: Record<string, unknown>,
	after: Record<string, unknown>,
): FieldChange[] {
	return recordChanges("params.", "param", before, after).flatMap((change) =>
		isRecord(change.before) && isRecord(change.after)
			? recordChanges(`${change.path}.`, "param_item", change.before, change.after).map((item) => ({
					...item,
					key: change.key as string,
					item: item.key as string,
				}))
			: [change],
	);
}

/** 字段顺序：先 before 节点中的字段，再 after 新增的字段。 */
function nodeChanges(before: Node, after: Node): FieldChange[] {
	const changes: FieldChange[] = [];
	const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
		(k) => k !== "id" && k !== "position",
	);
	for (const key of keys) {
		const [b, a] = [own(before, key), own(after, key)];
		if (equal(b, a)) continue;
		if (key === "inputs") {
			// 包节点的输入：逐项列出。
			changes.push(...recordChanges("inputs.", "input", asRecord(b), asRecord(a)));
		} else if (key === "params" && !Array.isArray(b) && !Array.isArray(a)) {
			// 异步任务节点的子流程参数映射：逐项列出。
			changes.push(...recordChanges("params.", "param_mapping", asRecord(b), asRecord(a)));
		} else if (key === "params") {
			changes.push(...paramChanges(paramsByName(b), paramsByName(a)));
		} else {
			changes.push({
				path: key,
				kind: Object.hasOwn(NODE_FIELD_KIND, key) ? (NODE_FIELD_KIND[key] as FieldKind) : "other",
				before: b,
				after: a,
			});
		}
	}
	return changes;
}

/** 注释框的字段：标题、备注、颜色、成员，按 before 中的顺序，再接 after 新增的。 */
function annotationChanges(before: NormalAnnotation, after: NormalAnnotation): FieldChange[] {
	const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
		(k) => k !== "id",
	);
	return keys
		.filter((k) => !equal(own(before, k), own(after, k)))
		.map((k) => ({
			path: k,
			// 只认表里自己的键：`toString`、`constructor` 这样和对象原型同名的字段（旧版本、草稿里多出来的）也是 `other`。
			kind: Object.hasOwn(ANNOTATION_FIELD_KIND, k)
				? (ANNOTATION_FIELD_KIND[k] as FieldKind)
				: "other",
			before: own(before, k),
			after: own(after, k),
		}));
}

const annotationRef = (a: NormalAnnotation): AnnotationRef => ({ id: a.id, title: a.title });

function diffAnnotations(before: NormalAnnotation[], after: NormalAnnotation[]) {
	const beforeById = new Map(before.map((a) => [a.id, a]));
	const afterById = new Map(after.map((a) => [a.id, a]));
	const changed: AnnotationChange[] = [];
	for (const a of before) {
		const other = afterById.get(a.id);
		const changes = other ? annotationChanges(a, other) : [];
		if (other && changes.length > 0) changed.push({ ...annotationRef(other), changes });
	}
	return {
		added: after.filter((a) => !beforeById.has(a.id)).map(annotationRef),
		removed: before.filter((a) => !afterById.has(a.id)).map(annotationRef),
		changed,
	};
}

const edgeKey = (e: DiffEdge) => `${e.kind}:${e.from}->${e.to}`;
/** 节点的写法：ID、种类，有显示名称时带上（新增、删除、改动的节点都要让人认得出是哪一个）。 */
const nodeRef = (n: Node): NodeRef => {
	// 草稿编辑到一半时字段可能不是字符串。
	const raw = n.kind === "subflow_entry" ? n.name : n.display_name;
	const name = typeof raw === "string" ? withoutEdgeWhitespace(raw) : "";
	return name === "" || name === n.id
		? { id: n.id, kind: n.kind }
		: { id: n.id, kind: n.kind, display_name: name };
};

/**
 * 从同一份 `before` 出发比较多份文档：`before` 只整理一次（{@link normalize}，大文档上是一次完整的解析），返回的函数每次只整理
 * `after`。结果和 {@link diffDocuments} 逐字节相同；比较只读整理出来的文档，不改它，所以同一个起点可以反复用
 * （结果里的前后值直接引用整理出来的文档：调用方只读结果，不要改它）。
 * 控制面的局部编辑在一次请求里拿同一份最新版本比两次（提交前判断有没有改动、提交后算响应里的差异，#1383）。
 */
export function diffFrom(before: DiffableDocument): (after: DiffableDocument) => DocumentDiff {
	const b = normalize(before);
	return (after) => diffNormal(b, normalize(after));
}

export function diffDocuments(before: DiffableDocument, after: DiffableDocument): DocumentDiff {
	return diffFrom(before)(after);
}

function diffNormal(b: NormalDoc, a: NormalDoc): DocumentDiff {
	const settings = [
		...(equal(b.default_agent, a.default_agent)
			? []
			: [
					{
						path: "default_agent",
						kind: "agent" as const,
						before: b.default_agent,
						after: a.default_agent,
					},
				]),
		...recordChanges("packages.", "package_version", b.packages, a.packages),
	];

	const beforeNodes = new Map(b.nodes.map((n) => [n.id, n]));
	const afterNodes = new Map(a.nodes.map((n) => [n.id, n]));
	const changed: NodeChange[] = [];
	const moved: string[] = [];
	for (const node of b.nodes) {
		const other = afterNodes.get(node.id);
		if (!other) continue;
		const changes = nodeChanges(node, other);
		if (changes.length > 0) changed.push({ ...nodeRef(other), changes });
		if (!equal(node.position, other.position)) moved.push(node.id);
	}

	const beforeEdges = new Set(b.edges.map(edgeKey));
	const afterEdges = new Set(a.edges.map(edgeKey));
	const plainEdge = (e: DiffEdge): DiffEdge => ({ from: e.from, to: e.to, kind: e.kind });

	return {
		settings,
		nodes: {
			added: a.nodes.filter((n) => !beforeNodes.has(n.id)).map(nodeRef),
			removed: b.nodes.filter((n) => !afterNodes.has(n.id)).map(nodeRef),
			changed,
		},
		edges: {
			added: a.edges.filter((e) => !beforeEdges.has(edgeKey(e))).map(plainEdge),
			removed: b.edges.filter((e) => !afterEdges.has(edgeKey(e))).map(plainEdge),
		},
		moved,
		annotations: diffAnnotations(b.annotations, a.annotations),
	};
}

type Items = readonly unknown[];

/** 没有任何差异；ignoreLayout 时忽略只移动了位置的节点。接受结构相同的差异（例如接口响应里的 DocumentDiffView）。 */
export function isEmptyDiff(
	diff: {
		settings: Items;
		nodes: { added: Items; removed: Items; changed: Items };
		edges: { added: Items; removed: Items };
		moved: Items;
		annotations: { added: Items; removed: Items; changed: Items };
	},
	options: { ignoreLayout?: boolean } = {},
): boolean {
	return (
		diff.settings.length === 0 &&
		diff.nodes.added.length === 0 &&
		diff.nodes.removed.length === 0 &&
		diff.nodes.changed.length === 0 &&
		diff.edges.added.length === 0 &&
		diff.edges.removed.length === 0 &&
		diff.annotations.added.length === 0 &&
		diff.annotations.removed.length === 0 &&
		diff.annotations.changed.length === 0 &&
		(options.ignoreLayout === true || diff.moved.length === 0)
	);
}
