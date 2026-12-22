import type {
	OrchestrationHeadView,
	OrchestrationView,
	StoredOrchestrationDocument,
} from "@sfly/schema";
import { Link } from "@tanstack/react-router";
import {
	ArrowLeftIcon,
	ChevronDownIcon,
	PlayIcon,
	Redo2Icon,
	Undo2Icon,
	Wand2Icon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { floatGroupClass, GroupDivider, ToolButton } from "#/components/canvas/CanvasDock";
import { StatusPill } from "#/components/status";
import { cn } from "#/lib/cn";
import { ACTION } from "#/lib/copy";
import { formatHourMinute } from "#/lib/format";
import { useProject } from "#/lib/project";
import { shortcutKeys, shortcutText } from "#/lib/shortcuts";
import { ConflictDialog } from "#/versions/ConflictDialog";
import type { Versioning } from "#/versions/useVersionedDraft";
import { Button, buttonVariants } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Truncate } from "@/components/ui/truncate";
import { checkSummary } from "./validation";

/** 画布模式：编辑，或叠加一次运行的节点状态（只读，#41）。 */
export type EditorMode = "edit" | "run";

/** 顶部控件组（上边距 12 + 高 42）占住的高度。 */
export const TOP_GROUP_SPACE = 54;

/**
 * 左上控件组：返回、场景名、版本（编辑起点，或运行绑定的版本）、检查状态、模式切换（E / R）。
 * 「运行状态」模式（#41）下检查状态换成 `runState`（运行状态、编号、耗时）。
 */
export function EditorTopLeft({
	orchestration,
	version,
	fieldErrors,
	warnings,
	onShowChecks,
	mode,
	onMode,
	runState,
}: {
	orchestration: OrchestrationView;
	version: number;
	/** 阻止保存的字段错误条数（检查结果里最先显示）。 */
	fieldErrors: number;
	warnings: number;
	onShowChecks(): void;
	mode: EditorMode;
	onMode(mode: EditorMode): void;
	runState?: ReactNode;
}) {
	const project = useProject();
	const summary = checkSummary(fieldErrors, warnings);
	return (
		<div className={cn(floatGroupClass, "top-3 left-3")}>
			<Link
				to="/p/$project/orchestrations"
				params={{ project }}
				aria-label="返回场景编排"
				className={buttonVariants({ variant: "ghost", size: "icon" })}
			>
				<ArrowLeftIcon />
			</Link>
			<nav aria-label="面包屑" className="flex min-w-0 items-center gap-1.25">
				<span className="text-meta whitespace-nowrap text-fg-3">场景编排</span>
				<span aria-hidden className="text-meta text-fg-3">
					/
				</span>
			</nav>
			<h1 className="m-0 max-w-80 min-w-0 px-1 text-[16px] leading-[24px] font-medium">
				<Truncate untrusted>{orchestration.name}</Truncate>
			</h1>
			{mode === "run" && (
				<span className="font-mono text-mono text-fg-3">
					{version === 0 ? "未保存过" : `v${version}`}
				</span>
			)}
			<GroupDivider />
			{mode === "run" ? (
				runState
			) : (
				<button
					type="button"
					className="cursor-pointer rounded-md px-1.5 py-1 hover:bg-raised"
					onClick={onShowChecks}
				>
					<StatusPill kind={summary.kind}>{summary.label}</StatusPill>
				</button>
			)}
			<GroupDivider />
			<fieldset
				aria-label="模式"
				className="m-0 inline-flex h-7.5 gap-0.5 rounded-lg border border-border bg-sunk p-0.5"
			>
				{(
					[
						["edit", "编辑", "canvas-mode-edit"],
						["run", "运行状态", "canvas-mode-run"],
					] as const
				).map(([value, label, shortcut]) => (
					<button
						key={value}
						type="button"
						aria-pressed={mode === value}
						title={value === "run" ? "在画布上查看最近一次运行的状态" : undefined}
						onClick={() => onMode(value)}
						className={cn(
							"flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-meta text-fg-2 hover:text-fg-1",
							mode === value && "bg-raised-2 text-fg-1",
						)}
					>
						{label}
						<Kbd>{shortcutText(shortcut)}</Kbd>
					</button>
				))}
			</fieldset>
		</div>
	);
}

/**
 * 右上控件组：保存状态、版本历史、保存（Ctrl S）、运行。保存状态只有需要处理的才带点：
 * 保存被拦截（红）、没有保存的修改或还没有保存过版本（琥珀，此时白色主操作是保存）；已保存是纯文字。
 * 字段错误属于检查结果，显示在左上控件组；保存按钮不因字段错误禁用，点它会把焦点放到出错的字段（ScenarioEditor 的 save）。
 * 白色主操作只有一个：有未保存的修改时是保存，否则是运行。保存被拦截（409）时弹出冲突对话框。
 */
export function EditorTopRight({
	orchestration,
	doc,
	versioning,
	onSave,
	onRun,
	onReload,
}: {
	orchestration: OrchestrationView;
	doc: StoredOrchestrationDocument;
	versioning: Versioning;
	onSave(): void;
	onRun(): void;
	onReload(head: OrchestrationHeadView): void;
}) {
	const project = useProject();
	const { base, dirty, save, conflict } = versioning;
	// 场景版本号是平台生成的数字；先取到局部变量，避免在 JSX 里直接写成员字段。
	const version = base.version;
	const unsaved = dirty || version === 0;
	const [showConflict, setShowConflict] = useState(false);
	useEffect(() => {
		if (conflict) setShowConflict(true);
	}, [conflict]);
	return (
		<div className={cn(floatGroupClass, "top-3 right-3")}>
			{conflict ? (
				<button type="button" className="cursor-pointer px-1" onClick={() => setShowConflict(true)}>
					<StatusPill kind="danger">保存被拦截</StatusPill>
				</button>
			) : unsaved ? (
				<StatusPill kind="warn" className="px-1">
					{dirty ? "有未保存的修改" : "还没有保存过版本"}
				</StatusPill>
			) : (
				<span className="flex items-center gap-1.5 px-1 text-[12px] leading-[16px] whitespace-nowrap text-fg-3">
					<span aria-hidden className="size-1.5 flex-none rounded-full bg-ok" />
					<span>
						已保存
						{base.created_at ? ` ${formatHourMinute(base.created_at)}` : ""}
					</span>
				</span>
			)}
			<Link
				to="/p/$project/orchestrations/$id/versions"
				params={{ project, id: orchestration.id }}
				aria-label="版本历史"
				className="inline-flex h-[30px] w-[104px] shrink-0 items-center gap-1.5 rounded-sm border border-border bg-raised px-2.5 font-mono text-[12px] leading-[16px] text-fg-1 hover:bg-raised-2"
			>
				<span>{version === 0 ? "未保存过" : `v${version}`}</span>
				{version > 0 && (
					<span className="rounded-xs border border-border bg-sunk px-1 text-[12px] leading-[16px] text-fg-3">
						草稿
					</span>
				)}
				<ChevronDownIcon className="ml-auto size-3.25 text-fg-3" />
			</Link>
			<Button
				variant={unsaved ? "primary" : "default"}
				disabled={save.isPending || (!dirty && version > 0)}
				onClick={onSave}
			>
				{save.isPending ? "保存中…" : "保存"}
				<Kbd className={cn(unsaved && "border-accent-fg/20 bg-accent-fg/10 text-accent-fg")}>
					{shortcutText("canvas-save")}
				</Kbd>
			</Button>
			<Tooltip>
				<TooltipTrigger
					render={<Button variant={unsaved ? "default" : "primary"} onClick={onRun} />}
				>
					<PlayIcon />
					运行
				</TooltipTrigger>
				<TooltipContent>
					运行
					{shortcutKeys("canvas-run")
						.flat()
						.map((key) => (
							<Kbd key={key}>{key}</Kbd>
						))}
				</TooltipContent>
			</Tooltip>
			<ConflictDialog
				open={showConflict}
				onOpenChange={setShowConflict}
				orchestration={orchestration}
				doc={doc}
				head={conflict?.head ?? versioning.staleHead}
				versioning={versioning}
				onReload={onReload}
			/>
		</div>
	);
}

/** 编辑时底部工具条右边的三个按钮：撤销、重做、整理布局。 */
export function EditorDockTools({
	history,
	onTidy,
}: {
	history: { canUndo: boolean; canRedo: boolean; undo(): void; redo(): void };
	onTidy(): void;
}) {
	return (
		<>
			<ToolButton
				label={ACTION.undo}
				shortcut="canvas-undo"
				disabled={!history.canUndo}
				onClick={history.undo}
			>
				<Undo2Icon />
			</ToolButton>
			<ToolButton
				label="重做"
				shortcut="canvas-redo"
				disabled={!history.canRedo}
				onClick={history.redo}
			>
				<Redo2Icon />
			</ToolButton>
			<ToolButton label="整理布局" shortcut="canvas-tidy" onClick={onTidy}>
				<Wand2Icon />
			</ToolButton>
		</>
	);
}
