import type { DocumentDiff } from "@sfly/orchestration";
import { ANNOTATION_DEFAULT_COLOR } from "@sfly/schema";
import { NodeNameInline } from "#/components/node-name";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { fixed, joinParts, valueParts } from "#/lib/untrusted-text";
import { FieldLabel, FieldValue, KindLabel, nodeName } from "./DocumentDiffView";
import {
	DIFF_ROW_LABEL,
	type DiffFilterId,
	type FieldDiffOwner,
	type FieldDiffRow,
	fieldDiffRows,
	filterFieldDiffRows,
} from "./versions-model";

/**
 * 04-G 字段级并排 diff：每一行是一项变更，左边是改前的值（旧值框），右边是改后的值（新值框），两列对齐。
 * 旧值在 `<del>` 里、新值在 `<ins>` 里（去掉下划线），值与字段名的写法沿用版本对比的 {@link FieldValue} / {@link FieldLabel}，
 * 别人写的文字各自在自己的边界上处理。窄屏（< 1024）旧值、→、新值竖着排（docs/design/iris/M4-spec/pages-admin.md 的 1.3 窄屏）。
 */
export function FieldDiffView({
	diff,
	filter = "all",
}: {
	diff: DocumentDiff;
	/** 顶部 chip 的筛选：默认「全部」；节点筛选只显示该节点的变更，「其他变更」只显示不属于节点的行。 */
	filter?: DiffFilterId;
}) {
	const rows = filterFieldDiffRows(fieldDiffRows(diff), filter);
	return (
		<ul aria-label="字段差异" className="m-0 flex list-none flex-col gap-2 p-0">
			{rows.map((row) => (
				<FieldDiffRowView key={row.key} row={row} />
			))}
		</ul>
	);
}

function FieldDiffRowView({ row }: { row: FieldDiffRow }) {
	const { label, before, after } = rowContent(row);
	return (
		<li className="flex min-w-0 flex-col">
			<span className="text-meta text-ink-subtle wrap-anywhere">{label}</span>
			<div className="mt-2 grid grid-cols-1 gap-2 lg:grid-cols-[minmax(0,1fr)_44px_minmax(0,1fr)] lg:items-center">
				<ValueBox side="old" value={before} />
				<span aria-hidden="true" className="font-mono text-mono text-muted-foreground lg:pl-3">
					→
				</span>
				<ValueBox side="new" value={after} />
			</div>
		</li>
	);
}

/** 一行变更的标签、改前的值、改后的值；哪边没有（新增 / 删除）就是 undefined，框里写「—」。 */
function rowContent(row: FieldDiffRow): {
	label: React.ReactNode;
	before: React.ReactNode;
	after: React.ReactNode;
} {
	switch (row.kind) {
		case "field": {
			// 注释框不写颜色就是灰色（ADR 0025）：改前、改后没有颜色时写「灰」，不算新增、删除。
			const change = row.change;
			const { before, after } =
				change.kind === "color"
					? {
							before: change.before ?? ANNOTATION_DEFAULT_COLOR,
							after: change.after ?? ANNOTATION_DEFAULT_COLOR,
						}
					: change;
			return {
				label: (
					<>
						{row.owner && <OwnerName owner={row.owner} />}
						{row.owner && " · "}
						<FieldLabel change={change} scope={row.scope} />
					</>
				),
				before: before === undefined ? undefined : <FieldValue change={change} value={before} />,
				after: after === undefined ? undefined : <FieldValue change={change} value={after} />,
			};
		}
		case "node": {
			const value = (
				<span>
					<NodeNameInline node={nodeName(row.node)} />（<KindLabel kind={row.node.kind} />）
				</span>
			);
			return row.change === "added"
				? { label: DIFF_ROW_LABEL.nodeAdded, before: undefined, after: value }
				: { label: DIFF_ROW_LABEL.nodeRemoved, before: value, after: undefined };
		}
		case "edge": {
			const value = (
				<span>
					<UntrustedText text={row.edge.from} /> → <UntrustedText text={row.edge.to} />
					{row.edge.kind === "dispatch" ? "（调度）" : ""}
				</span>
			);
			return row.change === "added"
				? { label: DIFF_ROW_LABEL.edgeAdded, before: undefined, after: value }
				: { label: DIFF_ROW_LABEL.edgeRemoved, before: value, after: undefined };
		}
		case "annotation": {
			const value = (
				<span>
					<UntrustedText text={row.annotation.title} />（
					<UntrustedText text={row.annotation.id} />）
				</span>
			);
			return row.change === "added"
				? { label: DIFF_ROW_LABEL.annotationAdded, before: undefined, after: value }
				: { label: DIFF_ROW_LABEL.annotationRemoved, before: value, after: undefined };
		}
		case "moved":
			return {
				label: DIFF_ROW_LABEL.moved,
				before: undefined,
				after: <UntrustedParts parts={joinParts(row.ids.map(valueParts), fixed`、`)} />,
			};
		default:
			// 编译期穷尽：加了新的行种类没处理，这里类型检查不过。
			unhandled(row);
			return { label: null, before: undefined, after: undefined };
	}
}

const unhandled = (_row: never): void => {};

function OwnerName({ owner }: { owner: FieldDiffOwner }) {
	return owner.kind === "node" ? (
		<NodeNameInline node={nodeName(owner.node)} />
	) : (
		<UntrustedText text={owner.annotation.title} />
	);
}

/**
 * 值框：旧值（`<del>`）中性底色，新值（`<ins>`）`selection` 底 + `accent` 描边 + `accent-hover` 字
 * （与草稿标签同色，「草稿 = 待发布差异」）；没有值时写「—」。
 */
function ValueBox({ side, value }: { side: "old" | "new"; value: React.ReactNode }) {
	const Tag = side === "old" ? "del" : "ins";
	return (
		<Tag
			className={cn(
				// 单行 30 高：text-mono 行高 20 + 上下 4（py-1）+ 边框 1×2。
				"flex min-w-0 items-center rounded-md border px-3 py-1 font-mono text-mono no-underline whitespace-pre-wrap wrap-anywhere",
				side === "old"
					? "border-border bg-secondary text-ink-subtle"
					: "border-primary bg-selection font-medium text-(--primary)",
			)}
		>
			<span className="min-w-0">
				{value === undefined || value === null ? (
					<span className="text-muted-foreground">—</span>
				) : (
					value
				)}
			</span>
		</Tag>
	);
}
