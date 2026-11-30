import type { DocumentDiff, FieldChange, NodeRef } from "@sfly/orchestration";
import { isEmptyDiff } from "@sfly/orchestration";
import { ANNOTATION_DEFAULT_COLOR, type AnnotationColor } from "@sfly/schema";
import { KIND_META } from "#/components/canvas/node-display";
import { NodeNameInline } from "#/components/node-name";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { DEFAULT_AGENT_LABEL, NODE_FIELD, PARAM_ITEM } from "#/editor/field-label";
import { ANNOTATION_COLOR_LABEL, ANNOTATION_FIELD_LABEL, INSPECTOR_PAGE, TERM } from "#/lib/copy";
import {
	fixed,
	joinParts,
	joinUntrusted,
	type TextPart,
	untrusted,
	untrustedJsonString,
} from "#/lib/untrusted-text";

/**
 * 两份场景文档的差异列表：场景设置、节点（新增 / 删除 / 修改的字段）、连线、注释框、布局。
 * 旧值划线（红），新值绿色；版本对比与保存冲突弹窗共用。
 */
export function DocumentDiffView({
	diff,
	beforeLabel,
	afterLabel,
}: {
	diff: DocumentDiff;
	beforeLabel: string;
	afterLabel: string;
}) {
	if (isEmptyDiff(diff)) {
		return <p className="m-0 text-sm text-fg-3">两边内容相同。</p>;
	}
	const { nodes, annotations } = diff;
	return (
		<div className="flex flex-col gap-3 text-sm">
			<p className="m-0 text-xs text-fg-3">
				<span className="text-danger-fg">− {beforeLabel}</span> →{" "}
				<span className="text-ok">+ {afterLabel}</span>
			</p>
			{diff.settings.length > 0 && (
				<DiffSection title={INSPECTOR_PAGE.sceneSettings}>
					{diff.settings.map((c) => (
						<ChangeRow key={c.path} change={c} scope="settings" />
					))}
				</DiffSection>
			)}
			{nodes.added.length + nodes.removed.length + nodes.changed.length > 0 && (
				<DiffSection title="节点">
					{nodes.added.map((n) => (
						<Row key={`+${n.id}`}>
							<Ins>
								+ <NodeNameInline node={nodeName(n)} />（<KindLabel kind={n.kind} />）
							</Ins>
						</Row>
					))}
					{nodes.removed.map((n) => (
						<Row key={`-${n.id}`}>
							<Del>
								− <NodeNameInline node={nodeName(n)} />（<KindLabel kind={n.kind} />）
							</Del>
						</Row>
					))}
					{nodes.changed.map((n) => (
						<div key={`~${n.id}`}>
							<Row>
								<span className="text-fg-1">
									<NodeNameInline node={nodeName(n)} />
								</span>
								<span className="text-fg-3">
									（<KindLabel kind={n.kind} />）
								</span>
							</Row>
							{n.changes.map((c) => (
								<ChangeRow key={c.path} change={c} scope="node" indent />
							))}
						</div>
					))}
				</DiffSection>
			)}
			{diff.edges.added.length + diff.edges.removed.length > 0 && (
				<DiffSection title="连线">
					{diff.edges.added.map((e) => (
						<Row key={`+${e.kind}${e.from}${e.to}`}>
							<Ins>
								+ <UntrustedText text={e.from} /> → <UntrustedText text={e.to} />
								{e.kind === "dispatch" ? "（调度）" : ""}
							</Ins>
						</Row>
					))}
					{diff.edges.removed.map((e) => (
						<Row key={`-${e.kind}${e.from}${e.to}`}>
							<Del>
								− <UntrustedText text={e.from} /> → <UntrustedText text={e.to} />
								{e.kind === "dispatch" ? "（调度）" : ""}
							</Del>
						</Row>
					))}
				</DiffSection>
			)}
			{annotations.added.length + annotations.removed.length + annotations.changed.length > 0 && (
				<DiffSection title={TERM.annotation}>
					{annotations.added.map((a) => (
						<Row key={`+${a.id}`}>
							<Ins>
								+ <UntrustedText text={a.title} />（<UntrustedText text={a.id} />）
							</Ins>
						</Row>
					))}
					{annotations.removed.map((a) => (
						<Row key={`-${a.id}`}>
							<Del>
								− <UntrustedText text={a.title} />（<UntrustedText text={a.id} />）
							</Del>
						</Row>
					))}
					{annotations.changed.map((a) => (
						<div key={`~${a.id}`}>
							<Row>
								<span className="text-fg-1">
									<UntrustedText text={a.title} />
								</span>
								<span className="font-mono text-fg-3">
									（<UntrustedText text={a.id} />）
								</span>
							</Row>
							{a.changes.map((c) => (
								<ChangeRow key={c.path} change={c} scope="annotation" indent />
							))}
						</div>
					))}
				</DiffSection>
			)}
			{diff.moved.length > 0 && (
				<DiffSection title="布局">
					<Row>
						<span className="text-fg-2">移动了：</span>
						<span className="font-mono">
							<UntrustedParts parts={joinUntrusted(diff.moved, fixed`, `)} />
						</span>
					</Row>
				</DiffSection>
			)}
		</div>
	);
}

function DiffSection({ title, children }: { title: string; children: React.ReactNode }) {
	return (
		<section aria-label={title}>
			<h4 className="m-0 mb-1 text-xs font-semibold text-fg-3">{title}</h4>
			{children}
		</section>
	);
}

function Row({ indent = false, children }: { indent?: boolean; children: React.ReactNode }) {
	// 在空格处折行，只有一个串长到放不下一行时才在串内断开：路径、参数名不被拦腰截成两个词。
	return (
		<div className={indent ? "py-0.5 pl-4 wrap-anywhere" : "py-0.5 wrap-anywhere"}>{children}</div>
	);
}

// 保留值里的换行（备注是多行文字）。
const Ins = ({ children }: { children: React.ReactNode }) => (
	<ins className="font-mono whitespace-pre-wrap text-ok no-underline">{children}</ins>
);
const Del = ({ children }: { children: React.ReactNode }) => (
	<del className="font-mono whitespace-pre-wrap text-danger-fg">{children}</del>
);

/** 改动的一项属于哪里：场景设置、节点、注释框（同一个结构键在不同地方的叫法不同）。 */
type Scope = "settings" | "node" | "annotation";

/**
 * 改动的一项：字段名、改前的值（划线）→ 改后的值。怎么写由差异这一层给的字段种类（`change.kind`，#714）决定，见 {@link FieldValue}：
 * 不从路径字符串或值的形状猜（包名、输入键是起的名字，可以就叫 `note`、`type`）。
 */
function ChangeRow({
	change,
	scope,
	indent = false,
}: {
	change: FieldChange;
	scope: Scope;
	indent?: boolean;
}) {
	// 注释框不写颜色就是灰色（ADR 0025）：改前、改后没有颜色时写「灰」，不算新增、删除。
	const { before, after } =
		change.kind === "color"
			? {
					before: change.before ?? ANNOTATION_DEFAULT_COLOR,
					after: change.after ?? ANNOTATION_DEFAULT_COLOR,
				}
			: change;
	return (
		<Row indent={indent}>
			<span className="text-fg-2">
				<FieldLabel change={change} scope={scope} />
			</span>{" "}
			{before !== undefined && (
				<Del>
					<FieldValue change={change} value={before} />
				</Del>
			)}
			{before !== undefined && after !== undefined && " → "}
			{after !== undefined && (
				<Ins>
					<FieldValue change={change} value={after} />
				</Ins>
			)}
			{after === undefined && <span className="text-fg-3">（删除）</span>}
			{before === undefined && <span className="text-fg-3">（新增）</span>}
		</Row>
	);
}

/** 原样的值写成一行字：字符串原样，别的写成 JSON（只给不显示的地方用，例如 React 的 key）。 */
const valueText = (value: unknown): string =>
	typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));

/**
 * 一个值写成一句话的各段：字符串本身是不可信的一段；别的写成 JSON，**每个字符串（键和值）在它自己的边界上**是不可信的一段，
 * 引号、括号、逗号、冒号是固定文案。先整段 `JSON.stringify` 再处理的话，字符串开头的零宽连接符前面多了一个引号，位置规则就判断不到了。
 * 字符串里原样显示的部分照 JSON 转义（{@link untrustedJsonString}）：内容里的 `"`、`,` 和数组的语法分得开。
 */
function valueParts(value: unknown): TextPart[] {
	return typeof value === "string" ? [untrusted(value)] : jsonParts(value);
}

function jsonParts(value: unknown): TextPart[] {
	if (typeof value === "string") return [fixed`"`, untrustedJsonString(value), fixed`"`];
	if (Array.isArray(value)) {
		return [fixed`[`, ...joinParts(value.map(jsonParts), fixed`,`), fixed`]`];
	}
	if (isRecord(value)) {
		const entries = Object.entries(value).filter(([, v]) => v !== undefined);
		return [
			fixed`{`,
			...joinParts(
				entries.map(([key, v]) => [fixed`"`, untrustedJsonString(key), fixed`":`, ...jsonParts(v)]),
				fixed`,`,
			),
			fixed`}`,
		];
	}
	// 数字、布尔、null：没有可以藏东西的地方，照样当不可信的一段。
	return [untrusted(JSON.stringify(value) ?? String(value))];
}

/** 单行、不可信：认不出来的值都按这个最严的写法。 */
const Line = ({ value }: { value: unknown }) => <UntrustedParts parts={valueParts(value)} />;

/**
 * 一个值怎么写，按字段种类穷尽地分支（加了新种类没处理，类型检查不过）。值都是别人写的（成员写的，或者节点包、Agent 报的）：
 * 多行的只有正文（备注）和节点输入里的字符串（换行、制表符是排版）；其余是单行的，制表符、换行也写出来。
 */
function FieldValue({ change, value }: { change: FieldChange; value: unknown }): React.ReactNode {
	switch (change.kind) {
		case "text":
		case "input":
			return typeof value === "string" ? (
				<UntrustedText text={value} mode="text" />
			) : (
				<Line value={value} />
			);
		case "seconds":
			return typeof value === "number" ? `${value} 秒` : <Line value={value} />;
		case "param":
			return isRecord(value) ? (
				<UntrustedParts parts={paramDeclParts(value)} />
			) : (
				<Line value={value} />
			);
		case "param_item":
			if ((change.item === "required" || change.item === "secret") && typeof value === "boolean")
				return value ? "是" : "否";
			return <Line value={value} />;
		case "members":
			if (!Array.isArray(value)) return <Line value={value} />;
			return value.length === 0 ? (
				"（无）"
			) : (
				<UntrustedParts parts={joinParts(value.map(valueParts), fixed`、`)} />
			);
		case "color":
			return typeof value === "string" && Object.hasOwn(ANNOTATION_COLOR_LABEL, value) ? (
				ANNOTATION_COLOR_LABEL[value as AnnotationColor]
			) : (
				<Line value={value} />
			);
		case "name":
		case "package_version":
		case "agent":
		case "param_mapping":
		case "other":
			return <Line value={value} />;
		default:
			// 编译期穷尽（加了新种类没处理，这里类型检查不过）；运行时认不出来的种类（旧客户端、不完整的数据）按单行、不可信写，不中止整个视图。
			unhandled(change.kind);
			return <Line value={value} />;
	}
}

/** 编译期的穷尽检查：参数类型是 never，所有种类都处理了才编译得过。运行时什么也不做。 */
const unhandled = (_kind: never): void => {};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 整条入口参数声明（新增或删除的参数）写成一句话：固定文案（「必填」……）和别人写的各段（类型、说明、默认值、引用的密钥名）
 * 分开，别人写的各自在自己的边界上处理。
 */
function paramDeclParts(p: Record<string, unknown>): TextPart[] {
	const flags: TextPart[][] = [
		valueParts(p.type),
		[p.required === true ? fixed`必填` : fixed`可选`],
		...(p.secret === true ? [[fixed`secret`]] : []),
	];
	if (p.description !== undefined)
		flags.push([fixed`说明「`, ...valueParts(p.description), fixed`」`]);
	// 默认值写成 JSON（字符串带引号），每个字符串在自己的边界上处理。
	if (p.default !== undefined) flags.push([fixed`默认 `, ...jsonParts(p.default)]);
	if (p.secret_ref !== undefined) flags.push([fixed`默认引用密钥 `, ...valueParts(p.secret_ref)]);
	return joinParts(flags, fixed` · `);
}

/** 文案表里有就用表里的叫法，没有（旧文档、不完全合法的草稿里的键）就把键当别人写的文字。 */
function tableLabel(table: Readonly<Record<string, string>>, key: string): React.ReactNode {
	return Object.hasOwn(table, key) ? table[key] : <UntrustedText text={key} />;
}

/** 节点的种类：表里有的写中文名，认不出来的种类原样当别人写的文字。 */
function KindLabel({ kind }: { kind: string }) {
	return Object.hasOwn(KIND_META, kind) ? (
		KIND_META[kind as keyof typeof KIND_META].label
	) : (
		<UntrustedText text={kind} />
	);
}

/** 字段名：动态的键（包名、输入键、参数名）是起的名字，各自经 `UntrustedText`；结构上的键查文案表。 */
function FieldLabel({ change, scope }: { change: FieldChange; scope: Scope }) {
	const key = <UntrustedText text={valueText(change.key ?? change.path)} />;
	switch (change.kind) {
		case "package_version":
			return <>包 {key} 的锁定版本</>;
		case "input":
		case "param_mapping":
		case "param":
			return <>参数 {key}</>;
		case "param_item":
			return (
				<>
					参数 {key} 的{tableLabel(PARAM_ITEM, change.item ?? "")}
				</>
			);
		case "agent":
			return scope === "settings" ? DEFAULT_AGENT_LABEL : tableLabel(NODE_FIELD, change.path);
		case "name":
		case "text":
		case "seconds":
		case "members":
		case "color":
		case "other":
			return tableLabel(scope === "annotation" ? ANNOTATION_FIELD_LABEL : NODE_FIELD, change.path);
		default:
			// 同 FieldValue：运行时认不出来的种类，字段名按路径写成不可信的一行。
			unhandled(change.kind);
			return <UntrustedText text={valueText(change.path)} />;
	}
}

/** 节点写成「显示名称（节点 ID）」，没有显示名称时只写节点 ID（#341，和运行监控一致）。 */
const nodeName = (n: NodeRef) => ({ node_id: n.id, display_name: n.display_name });
