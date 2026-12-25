import {
	FOCUS_ITEM_TITLE_MAX,
	type FocusItemView,
	focusKey,
	focusName,
	type StoredOrchestrationDocument,
	sameFocusList,
} from "@sfly/schema";
import { type DragEvent, useEffect, useRef, useState } from "react";
import { NodeName } from "#/components/node-name";
import { MemberText, UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import {
	ACTION,
	CHART_TYPE_LABEL,
	FOCUS,
	INSPECTOR_PAGE,
	LAST_EDITED_LABEL,
	TERM,
} from "#/lib/copy";
import { formatDateTime } from "#/lib/format";
import { member, memberPlain } from "#/lib/member-fields";
import { nodeNameParts } from "#/lib/run-names";
import {
	fixed,
	type TextPart,
	untrusted,
	untrustedPartsPlain,
	untrustedPlain,
} from "#/lib/untrusted-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ChevronDownIcon, ChevronUpIcon, GripVerticalIcon, XIcon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Truncate } from "@/components/ui/truncate";
import { QuotaCount } from "./FocusToggle";
import { chartMissingParts, removedAnnouncement, restoredAnnouncement } from "./focus-format";
import { indexAfterDrop, moveItem, renamedItem } from "./focus-list-edit";
import { useFocusItems } from "./use-focus-items";

/** 失效的项为什么失效；可用的项没有。 */
/** 失效的原因（分段：节点 ID 是成员写的、图表标题是节点包声明的，各自是一段）。 */
function invalidReason(item: FocusItemView, headVersion: number): TextPart[] | null {
	switch (item.status) {
		case "ok":
			return null;
		case "node_missing":
			return item.last_version === null
				? [
						fixed`节点 `,
						member("node.id", item.node_id),
						fixed` 不在任何版本里（复制场景时带过来的），运行里不会显示这一项`,
					]
				: [
						fixed`节点 `,
						member("node.id", item.node_id),
						fixed` 不在最新版本 v`,
						untrusted(String(headVersion)),
						fixed` 里，只在运行 v`,
						untrusted(String(item.last_version)),
						fixed` 及更早版本时显示`,
					];
		case "chart_missing":
			return chartMissingParts(item.chart);
	}
}

/** 节点在已保存版本里的显示名称；没有显示名称或节点不在里面时为 undefined。 */
function displayNameOf(saved: Pick<StoredOrchestrationDocument, "nodes">, nodeId: string) {
	const node = saved.nodes.find((n) => n.id === nodeId);
	return node && "display_name" in node ? node.display_name : undefined;
}

/** 刚移除的一项：撤销就是把移除之前的列表写回去。 */
interface Removed {
	name: string;
	key: string;
	before: FocusItemView[];
	after: FocusItemView[];
}

/** 正在拖动的一项，和它现在悬在哪个空位上（第 `slot` 项的前面；项数是末尾；还没悬在任何位置时为 null）。 */
interface Drag {
	from: number;
	slot: number | null;
}

/**
 * 场景设置的「关注项」页（画布编辑模式，不选节点时的检查器）：按显示顺序列出本场景的全部关注项，
 * 可以拖动手柄或用上移、下移排序、改名（清空回到图表标题）、移除（移除后马上可以撤销）。
 * 每项写来源节点（「显示名称（节点 ID）」，节点不在最新版本里时只写节点 ID）、图表和图表类型。
 * 失效的项照样列出并写明原因，也占名额。每次修改都是整份替换（`useFocusItems().replace`），立即生效，不产生新版本。
 *
 * 排序用上移、下移按钮时，焦点跟着那一项走，读屏播报新位置；到头的按钮用 `aria-disabled`，焦点才不会掉。
 */
export function FocusListPage({
	orchestrationId,
	saved,
}: {
	orchestrationId: string;
	/** 已保存的场景版本：来源节点的显示名称从这里取（关注项只能引用已保存的节点）。 */
	saved: Pick<StoredOrchestrationDocument, "nodes">;
}) {
	const focus = useFocusItems(orchestrationId);
	const { items, edit } = focus;
	const [removed, setRemoved] = useState<Removed | null>(null);
	const [drag, setDrag] = useState<Drag | null>(null);
	const [announcement, setAnnouncement] = useState("");
	const page = useRef<HTMLDivElement>(null);
	const refocus = useRef<string | null>(null);

	// 列表变了（新顺序已经画出来）以后，把焦点放回要去的那个控件：按钮随着那一项换了位置，撤销后回到恢复的那一行。
	// biome-ignore lint/correctness/useExhaustiveDependencies: 只在列表变化时执行
	useEffect(() => {
		const target = refocus.current;
		if (target === null) return;
		refocus.current = null;
		page.current?.querySelector<HTMLElement>(`[data-focus-id="${CSS.escape(target)}"]`)?.focus();
	}, [items]);

	const undoable = removed !== null && sameFocusList(items, removed.after);

	const moveTo = (from: number, to: number, refocusOn?: string) => {
		const item = items[from];
		if (item === undefined || to < 0 || to >= items.length || to === from) return;
		setRemoved(null);
		if (refocusOn !== undefined) refocus.current = refocusOn;
		focus.replace(moveItem(items, from, to));
		setAnnouncement(
			`${memberPlain("focus_item.title", focusName(item))} 移到第 ${to + 1} 位，共 ${items.length} 项`,
		);
	};

	const rename = (index: number, typed: string) => {
		const was = items[index];
		if (was === undefined) return;
		const now = renamedItem(was, typed);
		if (sameFocusList([was], [now])) return;
		setRemoved(null);
		focus.replace(items.map((item, i) => (i === index ? now : item)));
	};

	const remove = (index: number) => {
		const item = items[index];
		if (item === undefined) return;
		const after = items.filter((_, i) => i !== index);
		setRemoved({ name: focusName(item), key: focusKey(item), before: items, after });
		refocus.current = "undo";
		focus.replace(after);
		setAnnouncement(removedAnnouncement(focusName(item)));
	};

	const undo = () => {
		if (removed === null) return;
		refocus.current = `${removed.key}/name`;
		focus.replace(removed.before);
		setAnnouncement(restoredAnnouncement(removed.name));
		setRemoved(null);
	};

	const dragStart = (e: DragEvent<HTMLElement>, index: number) => {
		e.dataTransfer.effectAllowed = "move";
		e.dataTransfer.setData("text/plain", String(index));
		const row = e.currentTarget.closest("li");
		if (row) e.dataTransfer.setDragImage(row, 12, 16);
		setDrag({ from: index, slot: null });
	};
	const dragOver = (e: DragEvent<HTMLLIElement>, index: number) => {
		if (drag === null) return;
		e.preventDefault();
		e.dataTransfer.dropEffect = "move";
		const box = e.currentTarget.getBoundingClientRect();
		const slot = e.clientY < box.top + box.height / 2 ? index : index + 1;
		if (slot !== drag.slot) setDrag({ ...drag, slot });
	};
	const drop = (e: DragEvent<HTMLLIElement>) => {
		e.preventDefault();
		if (drag?.slot != null) moveTo(drag.from, indexAfterDrop(drag.from, drag.slot));
		setDrag(null);
	};
	const dropLine = (index: number) => {
		if (drag?.slot == null || indexAfterDrop(drag.from, drag.slot) === drag.from) return null;
		if (drag.slot === index) return "top";
		return drag.slot === items.length && index === items.length - 1 ? "bottom" : null;
	};

	return (
		<div ref={page} className="flex flex-col gap-2.5">
			<div className="flex flex-col gap-1 text-meta text-muted-foreground">
				<p className="m-0">
					<QuotaCount focus={focus} />
					{focus.invalid > 0 && FOCUS.invalidNote(focus.invalid)}
				</p>
				{edit && (
					<p className="m-0 text-ink-subtle">
						{LAST_EDITED_LABEL}{" "}
						<b className="font-medium text-foreground">
							<MemberText field="account.name" text={edit.updated_by} />
						</b>{" "}
						· {formatDateTime(edit.updated_at)}，
						{/* 控制面拼的句子，里面带着图表标题（节点包声明的、没起名时的显示名）：整句当别人写的文字。 */}
						<UntrustedText text={edit.summary} />
					</p>
				)}
			</div>
			{undoable && (
				<div className="flex items-center gap-2 rounded-md border border-border bg-secondary px-2.5 py-2 text-meta text-ink-subtle">
					<span className="min-w-0 flex-1">
						已移除「
						<MemberText field="focus_item.title" text={removed.name} />
						」，正在跑的运行也去掉了这一项。
					</span>
					<Button size="sm" data-focus-id="undo" onClick={undo}>
						{ACTION.undo}
					</Button>
				</div>
			)}
			{items.length > 0 ? (
				<>
					<p className="m-0 text-meta text-ink-subtle">
						运行时按这个顺序显示；{FOCUS.anomalyFirst}，但不改这里的顺序。拖动左侧手柄，或用
						{ACTION.moveUp}、{ACTION.moveDown}调整顺序。
					</p>
					<ul
						aria-label={TERM.focusItem}
						onDragLeave={(e) => {
							if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
								setDrag((d) => d && { ...d, slot: null });
							}
						}}
						className="m-0 flex list-none flex-col p-0"
					>
						{items.map((item, index) => {
							const key = focusKey(item);
							const reason = invalidReason(item, focus.headVersion);
							const line = dropLine(index);
							// 只用在可访问名称里：名称是作者起的（或图表标题），先写出看不见的字符。
							const name = memberPlain("focus_item.title", focusName(item));
							const node = {
								node_id: item.node_id,
								display_name:
									item.status === "node_missing" ? undefined : displayNameOf(saved, item.node_id),
							};
							return (
								<li
									key={key}
									onDragOver={(e) => dragOver(e, index)}
									onDrop={drop}
									className={cn(
										"relative flex items-start gap-1.5 border-t border-border py-2 first:border-t-0",
										drag?.from === index && "opacity-50",
									)}
								>
									{line && (
										<span
											aria-hidden="true"
											className={cn(
												"pointer-events-none absolute inset-x-0 h-0.5 bg-primary",
												line === "top" ? "-top-px" : "-bottom-px",
											)}
										/>
									)}
									<span
										draggable
										data-focus-handle=""
										aria-hidden="true"
										onDragStart={(e) => dragStart(e, index)}
										onDragEnd={() => setDrag(null)}
										className="flex h-7.5 flex-none cursor-grab items-center text-muted-foreground hover:text-foreground active:cursor-grabbing"
									>
										<GripVerticalIcon className="size-4" />
									</span>
									<div className="min-w-0 flex-1">
										<NameField
											item={item}
											node={untrustedPartsPlain(nodeNameParts(node))}
											focusId={`${key}/name`}
											onRename={(typed) => rename(index, typed)}
										/>
										<div className="flex px-2.25 text-meta text-muted-foreground">
											<NodeName node={node} className="min-w-0" />
											<span className="flex-none whitespace-pre"> · </span>
											<Truncate untrusted>{`${TERM.chart} ${item.chart}`}</Truncate>
										</div>
										{reason && (
											<div className="px-2.25 text-meta text-muted-foreground">
												<UntrustedParts parts={reason} />
											</div>
										)}
									</div>
									<div className="flex h-7.5 flex-none items-center gap-0.5">
										<span className="mr-1 flex w-12 flex-none justify-end">
											{item.status === "ok" && <Badge>{CHART_TYPE_LABEL[item.chart_type]}</Badge>}
										</span>
										<MoveButton
											label={`${ACTION.moveUp} ${name}`}
											focusId={`${key}/up`}
											disabled={index === 0}
											onMove={() => moveTo(index, index - 1, `${key}/up`)}
										>
											<ChevronUpIcon />
										</MoveButton>
										<MoveButton
											label={`${ACTION.moveDown} ${name}`}
											focusId={`${key}/down`}
											disabled={index === items.length - 1}
											onMove={() => moveTo(index, index + 1, `${key}/down`)}
										>
											<ChevronDownIcon />
										</MoveButton>
										<Button
											variant="ghost"
											size="icon-sm"
											aria-label={`移除${TERM.focusItem} ${name}`}
											onClick={() => remove(index)}
										>
											<XIcon />
										</Button>
									</div>
								</li>
							);
						})}
					</ul>
				</>
			) : (
				<p className="m-0 text-meta text-muted-foreground">还没有{TERM.focusItem}。</p>
			)}
			<p className="m-0 text-meta text-muted-foreground">
				{FOCUS.notVersioned}正在跑的运行也会跟着变。要添加：选中节点，在「
				{INSPECTOR_PAGE.docWithMetrics}」里对
				{TERM.chart}点「{ACTION.focus}」。
			</p>
			<output className="sr-only">{untrustedPlain(announcement)}</output>
		</div>
	);
}

/**
 * 关注项的名字：输入框里是现在的名字（没起名时是图表标题），失焦或按回车写入，Esc 放弃这次输入。
 * 清空、或者写成图表标题，都回到没起名（renamedItem）。
 */
function NameField({
	item,
	node,
	focusId,
	onRename,
}: {
	item: FocusItemView;
	/** 来源节点的写法（「显示名称（节点 ID）」）。 */
	node: string;
	focusId: string;
	onRename(typed: string): void;
}) {
	const [typed, setTyped] = useState<string | null>(null);
	const commit = () => {
		if (typed === null) return;
		setTyped(null);
		onRename(typed);
	};
	return (
		<Input
			aria-label={FOCUS.nameField(node, untrustedPlain(item.chart))}
			data-focus-id={focusId}
			maxLength={FOCUS_ITEM_TITLE_MAX}
			value={typed ?? focusName(item)}
			onChange={(e) => setTyped(e.target.value)}
			onBlur={commit}
			onKeyDown={(e) => {
				// 输入法组字时回车、Esc 是选字和放弃组字（keyCode 229：Safari 在组字结束的那次按键上 isComposing 已经是 false）。
				if (e.nativeEvent.isComposing || e.keyCode === 229) return;
				if (e.key === "Enter") commit();
				else if (e.key === "Escape" && typed !== null) {
					e.preventDefault();
					setTyped(null);
				}
			}}
			className="font-medium"
		/>
	);
}

/** 上移、下移按钮：到头的用 `aria-disabled`，键盘焦点停在原处（`disabled` 会让焦点掉到页面上）。 */
function MoveButton({
	label,
	focusId,
	disabled,
	onMove,
	children,
}: {
	label: string;
	focusId: string;
	disabled: boolean;
	onMove(): void;
	children: React.ReactNode;
}) {
	return (
		<Button
			variant="ghost"
			size="icon-sm"
			aria-label={label}
			aria-disabled={disabled || undefined}
			data-focus-id={focusId}
			onClick={() => {
				if (!disabled) onMove();
			}}
			className="aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
		>
			{children}
		</Button>
	);
}
