import { nodeNameWithId, subflowLabel, subflowTree } from "@sfly/orchestration";
import {
	ANNOTATION_TITLE_MAX,
	type Annotation,
	annotationColor,
	withoutEdgeWhitespace,
} from "@sfly/schema";
import { AnnotationColorPicker } from "#/components/canvas/AnnotationColorPicker";
import { UntrustedText } from "#/components/untrusted-text";
import { TERM } from "#/lib/copy";
import { untrustedPlain } from "#/lib/untrusted-text";
import { Button } from "@/components/ui/button";
import { TrashIcon, XIcon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Truncate } from "@/components/ui/truncate";
import { withColor } from "../annotations";
import { annotationFieldKey } from "../field-drafts";
import { Field, FieldList, SectionTitle } from "./fields";
import type { InspectorContext } from "./Inspector";
import { Header } from "./InspectorHeader";
import { useInspectorReadOnly } from "./read-only";

interface Member {
	/** 节点 ID；子流程成员是子流程入口的节点 ID。 */
	id: string;
	label: string;
	exists: boolean;
	remove(annotation: Annotation): Annotation;
}

/**
 * 选中注释框时的检查器：标题、颜色、备注、成员列表（逐个移出、前往成员），删除注释框（成员节点不动）。
 * 标题和备注的连续输入各合成一步撤销，换一次颜色是一步；选灰色时去掉 `color`（不写就是灰色）。
 * 删除注释框只在这里（标题区的删除按钮，#818）：移出最后一个成员时注释框留着，成员列表是空的，画布上不画框。
 * 输入框带 `data-field-key`（annotationFieldKey）：新建后、保存被字段错误拦下时，编辑器用它把焦点放过来。
 */
export function AnnotationInspector({
	annotation,
	context,
	onCollapse,
}: {
	annotation: Annotation;
	context: InspectorContext;
	onCollapse(): void;
}) {
	const { id } = annotation;
	const errorOf = (field: string) =>
		context.shownFieldErrors.find((e) => e.annotationId === id && e.field === field)?.message;
	const change = (next: Annotation, field?: string) => context.onChangeAnnotation(next, field);

	const nodes = new Map(context.doc.nodes.map((n) => [n.id, n]));
	const members: Member[] = [
		...annotation.nodes.map((nodeId): Member => {
			const node = nodes.get(nodeId);
			return {
				id: nodeId,
				label: node ? nodeNameWithId(node) : nodeId,
				exists: node !== undefined,
				remove: (a) => ({ ...a, nodes: a.nodes.filter((n) => n !== nodeId) }),
			};
		}),
		...annotation.subflows.map((entryId): Member => {
			const entry = nodes.get(entryId);
			// 子流程成员连同它下级的子流程（docs/SEMANTICS.md §1.6）：有下级时写出有几个，人才知道框里为什么还有它们。
			const below = subflowTree(context.doc, entryId).length - 1;
			const name = entry?.kind === "subflow_entry" ? subflowLabel(entry) : entryId;
			return {
				id: entryId,
				label: below > 0 ? `子流程 ${name}（连同 ${below} 个下级子流程）` : `子流程 ${name}`,
				exists: entry?.kind === "subflow_entry",
				remove: (a) => ({ ...a, subflows: a.subflows.filter((s) => s !== entryId) }),
			};
		}),
	];

	const readOnly = useInspectorReadOnly();
	return (
		<>
			<Header
				onCollapse={onCollapse}
				title={<UntrustedText text={withoutEdgeWhitespace(annotation.title) || id} />}
				row={
					<>
						<span>{TERM.annotation}</span>
						<span className="font-mono text-ink-subtle">{id}</span>
					</>
				}
				actions={
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label="删除注释框"
						disabled={readOnly}
						aria-disabled={readOnly || undefined}
						onClick={() => context.onDeleteAnnotation(id)}
					>
						<TrashIcon />
					</Button>
				}
			/>
			<FieldList data-focus-start="" className="flex-none border-b border-border px-4 pt-3">
				<Field
					label="标题"
					required
					error={errorOf("title")}
					fieldKey={annotationFieldKey(id, "title")}
				>
					{(control) => (
						<Input
							{...control}
							value={annotation.title}
							placeholder={`这一组节点在做什么（最多 ${ANNOTATION_TITLE_MAX} 个字符）`}
							onChange={(e) => change({ ...annotation, title: e.target.value }, "title")}
						/>
					)}
				</Field>
				<Field label="颜色">
					{(control) => (
						<AnnotationColorPicker
							id={control.id}
							aria-labelledby={`${control.id}-label`}
							value={annotationColor(annotation)}
							onChange={(color) => change(withColor(annotation, color))}
						/>
					)}
				</Field>
				<Field label={TERM.note} error={errorOf("note")} fieldKey={annotationFieldKey(id, "note")}>
					{(control) => (
						<Textarea
							{...control}
							value={annotation.note ?? ""}
							placeholder="怎么做、为什么这样做（可选）"
							onChange={(e) =>
								change(
									{ ...annotation, note: e.target.value === "" ? undefined : e.target.value },
									"note",
								)
							}
						/>
					)}
				</Field>
			</FieldList>
			<div className="min-h-0 flex-1 overflow-auto px-4 py-3">
				<SectionTitle>成员</SectionTitle>
				<ul aria-label="成员" className="m-0 flex list-none flex-col gap-1 p-0">
					{members.map((m, i) => (
						<li
							// biome-ignore lint/suspicious/noArrayIndexKey: 同一个成员可能写了两次（来自命令行），只能按位置区分
							key={i}
							className="flex items-center gap-1 rounded-md bg-secondary py-0.5 pr-0.5 pl-2.5 text-body"
						>
							<Truncate untrusted className="flex-1">
								{m.label}
							</Truncate>
							<Button
								variant="ghost"
								size="sm"
								aria-label={`前往 ${untrustedPlain(m.label)}`}
								disabled={!m.exists}
								onClick={() => context.onLocate(m.id)}
							>
								前往
							</Button>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={`移出 ${untrustedPlain(m.label)}`}
								disabled={readOnly}
								aria-disabled={readOnly || undefined}
								onClick={() => change(m.remove(annotation))}
							>
								<XIcon />
							</Button>
						</li>
					))}
				</ul>
				{members.length === 0 && (
					<p className="m-0 text-body text-ink-subtle">没有成员，画布上不显示这个框。</p>
				)}
				<p className="m-0 mt-2 text-meta text-muted-foreground">
					把节点拖进框里就加入，按住 Alt
					拖出框就移出，也可以用节点的右键菜单。移出最后一个成员后注释框还在，不要了就用上方的删除按钮；删除注释框时，里面的节点不动。
				</p>
			</div>
		</>
	);
}
