import type { AnnotationChange, DocumentDiff, FieldChange, NodeRef } from "@sfly/orchestration";
import { isEmptyDiff } from "@sfly/orchestration";
import { ANNOTATION_DEFAULT_COLOR, type AnnotationColor } from "@sfly/schema";
import { KIND_META } from "#/components/canvas/node-display";
import { NodeNameInline } from "#/components/node-name";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { DEFAULT_AGENT_LABEL, NODE_FIELD, PARAM_ITEM } from "#/editor/field-label";
import { ANNOTATION_COLOR_LABEL, ANNOTATION_FIELD_LABEL, INSPECTOR_PAGE, TERM } from "#/lib/copy";
import type { TextPart } from "#/lib/untrusted-text";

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
						<ChangeRow key={c.path} change={c} />
					))}
				</DiffSection>
			)}
			{nodes.added.length + nodes.removed.length + nodes.changed.length > 0 && (
				<DiffSection title="节点">
					{nodes.added.map((n) => (
						<Row key={`+${n.id}`}>
							<Ins>
								+ <NodeNameInline node={nodeName(n)} />（{kindLabel(n.kind)}）
							</Ins>
						</Row>
					))}
					{nodes.removed.map((n) => (
						<Row key={`-${n.id}`}>
							<Del>
								− <NodeNameInline node={nodeName(n)} />（{kindLabel(n.kind)}）
							</Del>
						</Row>
					))}
					{nodes.changed.map((n) => (
						<div key={`~${n.id}`}>
							<Row>
								<span className="text-fg-1">
									<NodeNameInline node={nodeName(n)} />
								</span>
								<span className="text-fg-3">（{kindLabel(n.kind)}）</span>
							</Row>
							{n.changes.map((c) => (
								<ChangeRow key={c.path} change={paramFieldChange(c)} indent />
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
								+ {e.from} → {e.to}
								{e.kind === "dispatch" ? "（调度）" : ""}
							</Ins>
						</Row>
					))}
					{diff.edges.removed.map((e) => (
						<Row key={`-${e.kind}${e.from}${e.to}`}>
							<Del>
								− {e.from} → {e.to}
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
								+ <UntrustedText text={a.title} />（{a.id}）
							</Ins>
						</Row>
					))}
					{annotations.removed.map((a) => (
						<Row key={`-${a.id}`}>
							<Del>
								− <UntrustedText text={a.title} />（{a.id}）
							</Del>
						</Row>
					))}
					{annotations.changed.map((a) => (
						<div key={`~${a.id}`}>
							<Row>
								<span className="text-fg-1">
									<UntrustedText text={a.title} />
								</span>
								<span className="font-mono text-fg-3">（{a.id}）</span>
							</Row>
							{a.changes.map((c) => (
								<ChangeRow
									key={c.path}
									change={annotationChange(c)}
									label={ANNOTATION_FIELD_LABEL[c.path] ?? c.path}
									indent
								/>
							))}
						</div>
					))}
				</DiffSection>
			)}
			{diff.moved.length > 0 && (
				<DiffSection title="布局">
					<Row>
						<span className="text-fg-2">移动了：</span>
						<span className="font-mono">{diff.moved.join(", ")}</span>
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

function ChangeRow({
	change,
	indent = false,
	label,
}: {
	change: FieldChange;
	indent?: boolean;
	label?: string;
}) {
	// 值都是别人写的：节点和设置里有几项来自节点包和 Agent，其余是成员写的（显示名称、备注、子流程名称、注释框的标题和备注、
	// 参数说明……，#714）。按字段本身是单行还是多行处理：多行的（备注、节点输入的值）保留换行和制表符，单行的名字把它们也写出来。
	const seconds = label === undefined && SECONDS_FIELDS.has(change.path);
	const multiline = isMultilineField(change.path);
	const value = (v: unknown) => {
		if (seconds && typeof v === "number") return `${v} 秒`;
		if (multiline && typeof v === "string") return <UntrustedText text={v} mode="text" />;
		return <UntrustedParts parts={formatParts(v)} />;
	};
	return (
		<Row indent={indent}>
			<span className="text-fg-2">{label ?? <FieldLabel path={change.path} />}</span>{" "}
			{change.before !== undefined && <Del>{value(change.before)}</Del>}
			{change.before !== undefined && change.after !== undefined && " → "}
			{change.after !== undefined && <Ins>{value(change.after)}</Ins>}
			{change.after === undefined && <span className="text-fg-3">（删除）</span>}
			{change.before === undefined && <span className="text-fg-3">（新增）</span>}
		</Row>
	);
}

/** 成员列表写成「a、b」，没有成员写「（无）」；颜色写颜色名，不写颜色的是「灰」。 */
function annotationChange(change: AnnotationChange["changes"][number]): FieldChange {
	const members = (value: unknown) => (Array.isArray(value) ? value.join("、") || "（无）" : value);
	const color = (value: unknown) =>
		ANNOTATION_COLOR_LABEL[(value ?? ANNOTATION_DEFAULT_COLOR) as AnnotationColor] ?? value;
	if (change.path === "color")
		return { ...change, before: color(change.before), after: color(change.after) };
	return change.path === "nodes" || change.path === "subflows"
		? { ...change, before: members(change.before), after: members(change.after) }
		: change;
}

const kindLabel = (kind: string) => KIND_META[kind as keyof typeof KIND_META]?.label ?? kind;

/** 节点写成「显示名称（节点 ID）」，没有显示名称时只写节点 ID（#341，和运行监控一致）。 */
const nodeName = (n: NodeRef) => ({ node_id: n.id, display_name: n.display_name });

/**
 * 可以多行的字段：备注（节点、注释框、运行通知的 `note`，场景文档里是多行的正文）和节点输入的值（场景里填的，字符串可以有换行）。
 * 其余是单行的：显示名称、子流程名称、注释框的标题、参数说明、Agent、包名……
 */
const isMultilineField = (path: string): boolean =>
	path === "note" || path.endsWith(".note") || path.startsWith("inputs.");

/** 秒数的字段：前后值后面写上单位（字段名和检查器一样，不带单位）。 */
const SECONDS_FIELDS = new Set(["timeout", "queue_timeout"]);

function paramFieldChange(change: FieldChange): FieldChange {
	const field = paramField(change.path);
	if (field !== "required" && field !== "secret") return change;
	const yesNo = (v: unknown) => (v === undefined ? v : v === true ? "是" : "否");
	return { ...change, before: yesNo(change.before), after: yesNo(change.after) };
}

/** `params.<参数名>.<字段>` 里的字段；不是这种写法时是 undefined。参数名只有字母、数字和下划线，不含点。 */
function paramField(path: string): string | undefined {
	const [head, , field, ...rest] = path.split(".");
	return head === "params" && field !== undefined && rest.length === 0 ? field : undefined;
}

/** 字段名：包名（锁定版本）和输入键是节点包声明的，不限字符，单独过 `UntrustedText`；参数名是场景自己声明的。 */
function FieldLabel({ path }: { path: string }) {
	const [head, ...rest] = path.split(".");
	const tail = rest.join(".");
	if (head === "packages") {
		return (
			<>
				包 <UntrustedText text={tail} /> 的锁定版本
			</>
		);
	}
	if (head === "inputs") {
		return (
			<>
				参数 <UntrustedText text={tail} />
			</>
		);
	}
	if (head === "params") {
		const field = paramField(path);
		if (field === undefined) return `参数 ${tail}`;
		return `参数 ${rest[0]} 的${PARAM_ITEM[field] ?? field}`;
	}
	if (path === "default_agent") return DEFAULT_AGENT_LABEL;
	return NODE_FIELD[path] ?? path;
}

/**
 * 一个值写成一句话的各段：别人写的部分（字符串本身、参数说明、默认值、引用的密钥名）是单独的 `{ untrusted }` 段，
 * 显示时在各自的边界上按单行处理；固定文案（类型、「必填」……）原样。
 */
function formatParts(value: unknown): TextPart[] {
	if (typeof value === "string") return [{ untrusted: value }];
	if (
		typeof value === "object" &&
		value !== null &&
		"name" in value &&
		"type" in value &&
		!Array.isArray(value)
	) {
		// 入口参数声明
		const p = value as {
			type: string;
			required?: boolean;
			secret?: boolean;
			secret_ref?: string;
			default?: unknown;
			description?: string;
		};
		const flags: TextPart[][] = [
			[p.type],
			[p.required ? "必填" : "可选"],
			...(p.secret ? [[TERM.secret]] : []),
		];
		if (p.description !== undefined) flags.push(["说明「", { untrusted: p.description }, "」"]);
		if (p.default !== undefined) flags.push(["默认 ", { untrusted: JSON.stringify(p.default) }]);
		if (p.secret_ref !== undefined) flags.push(["默认引用密钥 ", { untrusted: p.secret_ref }]);
		return flags.flatMap((flag, i) => (i === 0 ? flag : [" · ", ...flag]));
	}
	return [{ untrusted: JSON.stringify(value) }];
}
