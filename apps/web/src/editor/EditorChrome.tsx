import type {
	OrchestrationHeadView,
	OrchestrationView,
	StoredOrchestrationDocument,
} from "@sfly/schema";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { MutedAvatarStack } from "#/components/app-shell/MutedAvatarStack";
import { GroupDivider, ToolButton } from "#/components/canvas/CanvasDock";
import { StatusPill } from "#/components/status";
import { cn } from "#/lib/cn";
import { ACTION } from "#/lib/copy";
import { formatHourMinute } from "#/lib/format";
import { useProject } from "#/lib/project";
import { shortcutKeys, shortcutText } from "#/lib/shortcuts";
import { ConflictDialog } from "#/versions/ConflictDialog";
import type { Versioning } from "#/versions/useVersionedDraft";
import { Button, buttonVariants } from "@/components/ui/button";
import {
	ArrowLeftIcon,
	ChevronDownIcon,
	PlayIcon,
	Redo2Icon,
	ShieldCheckIcon,
	Undo2Icon,
	WandSparklesIcon,
} from "@/components/ui/icon";
import { Kbd } from "@/components/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Truncate } from "@/components/ui/truncate";
import {
	type EditorMode,
	isModePressed,
	MODE_OPTIONS,
	runButtonVariant,
	snapshotLabel,
	validateLabel,
} from "./controls";

export type { EditorMode };

/** 顶部控件组（上边距 12 + 高 42）占住的高度。 */
export const TOP_GROUP_SPACE = 54;

/**
 * 左上控件组：返回、面包屑、场景名；运行查看时是运行绑定的版本与 `runState`（运行状态、编号、耗时）。
 * 检查状态（校验按钮）和模式分段在右上控件组（01-A）。
 */
export function EditorTopLeft({
	orchestration,
	version,
	mode,
	runState,
}: {
	orchestration: OrchestrationView;
	version: number;
	mode: EditorMode;
	runState?: ReactNode;
}) {
	const project = useProject();
	return (
		<div className="flex min-w-0 flex-1 items-center gap-2">
			<Link
				to="/p/$project/orchestrations"
				params={{ project }}
				aria-label="返回场景编排"
				className={buttonVariants({ variant: "ghost", size: "icon" })}
			>
				<ArrowLeftIcon />
			</Link>
			<nav aria-label="面包屑" className="flex min-w-0 items-center gap-1">
				<span className="text-meta whitespace-nowrap text-muted-foreground">场景编排</span>
				<span aria-hidden className="text-meta text-muted-foreground">
					/
				</span>
			</nav>
			<h1 className="m-0 max-w-80 min-w-0 px-1 text-[16px] leading-[24px] font-medium">
				<Truncate untrusted>{orchestration.name}</Truncate>
			</h1>
			{mode === "run" && (
				<>
					<span className="font-mono text-mono text-muted-foreground">
						{version === 0 ? "未保存过" : `v${version}`}
					</span>
					<GroupDivider />
					{runState}
				</>
			)}
		</div>
	);
}

/** 模式分段（01-A / 01-C / D-14）：「编辑 / 只读」，92×30，激活块 44×24。运行查看是只读视图，按下「只读」。 */
export function ModeSegmented({
	mode,
	onMode,
}: {
	mode: EditorMode;
	onMode(mode: EditorMode): void;
}) {
	return (
		<fieldset
			aria-label="模式"
			className="m-0 inline-flex h-8 w-[92px] shrink-0 gap-1 rounded-md border border-border bg-secondary p-1"
		>
			{MODE_OPTIONS.map((option) => {
				const pressed = isModePressed(mode, option.value);
				return (
					<Button
						key={option.value}
						variant="ghost"
						aria-pressed={pressed}
						onClick={() => onMode(option.value)}
						className={cn(
							"h-6 flex-1 rounded-sm border-transparent px-0 text-meta font-normal text-muted-foreground hover:bg-transparent hover:text-foreground",
							pressed &&
								"bg-selection font-medium text-foreground hover:bg-selection hover:text-foreground",
						)}
					>
						{option.label}
					</Button>
				);
			})}
		</fieldset>
	);
}

/**
 * 右上控件组（01-A / 01-C）：头像叠组、保存状态、版本历史、保存（Ctrl S）、模式分段（编辑 / 只读）、校验、运行。
 * 保存状态只有需要处理的才带点：保存被拦截（红）、没有保存的修改或还没有保存过版本（琥珀，此时白色主操作是保存）；
 * 已保存是纯文字（ok 点）；只读快照是 queued 环点 +「只读快照 · vN」。
 * 字段错误属于校验结果，显示在「校验」按钮上；保存按钮不因字段错误禁用，点它会把焦点放到出错的字段（ScenarioEditor 的 save）。
 * 白色主操作只有一个：有未保存的修改时是保存；否则是运行（D-05：检查器打开时降为次按钮，关闭时恢复主按钮）。
 * 只读快照里保存隐藏、运行禁用、校验仍可点。保存被拦截（409）时弹出冲突对话框。
 */
export function EditorTopRight({
	orchestration,
	doc,
	versioning,
	onSave,
	onRun,
	onReload,
	mode,
	onMode,
	readOnly,
	fieldErrors,
	warnings,
	validating,
	inspectorOpen,
	onShowChecks,
}: {
	orchestration: OrchestrationView;
	doc: StoredOrchestrationDocument;
	versioning: Versioning;
	onSave(): void;
	onRun(): void;
	onReload(head: OrchestrationHeadView): void;
	mode: EditorMode;
	onMode(mode: EditorMode): void;
	readOnly: boolean;
	fieldErrors: number;
	warnings: number;
	validating: boolean;
	inspectorOpen: boolean;
	onShowChecks(): void;
}) {
	const project = useProject();
	const { base, dirty, save, conflict } = versioning;
	// 场景版本号是平台生成的数字；先取到局部变量，避免在 JSX 里直接写成员字段。
	const version = base.version;
	const unsaved = dirty || version === 0;
	const validation = validateLabel(validating, fieldErrors, warnings);
	const [showConflict, setShowConflict] = useState(false);
	useEffect(() => {
		if (conflict) setShowConflict(true);
	}, [conflict]);
	return (
		<div className="flex flex-none items-center gap-2">
			<MutedAvatarStack project={project} />
			{readOnly ? (
				<span className="flex items-center gap-2 px-1 text-[12px] leading-[16px] whitespace-nowrap text-muted-foreground">
					<span
						aria-hidden
						className="size-2 flex-none rounded-full border-[1.5px] border-queued"
					/>
					<span>{snapshotLabel(version)}</span>
				</span>
			) : conflict ? (
				<Button variant="ghost" className="h-auto p-0" onClick={() => setShowConflict(true)}>
					<StatusPill kind="danger">保存被拦截</StatusPill>
				</Button>
			) : unsaved ? (
				<StatusPill kind="warn" className="px-1">
					{dirty ? "有未保存的修改" : "还没有保存过版本"}
				</StatusPill>
			) : (
				<span className="flex items-center gap-2 px-1 text-[12px] leading-[16px] whitespace-nowrap text-muted-foreground">
					<span aria-hidden className="size-2 flex-none rounded-full bg-ok" />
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
				// 至少 104 宽；带「草稿」徽标时按内容撑宽，版本号、草稿徽标和箭头各占一行，徽标不再被挤成竖排（W4 P2-1）。
				className="inline-flex h-8 min-w-[104px] shrink-0 items-center gap-2 rounded-md border border-border bg-secondary px-3 font-mono text-[12px] leading-[16px] whitespace-nowrap text-foreground hover:bg-muted"
			>
				<span className="whitespace-nowrap">{version === 0 ? "未保存过" : `v${version}`}</span>
				{version > 0 && (
					<span className="shrink-0 rounded-sm border border-border bg-surface-inset px-1 text-[12px] leading-[16px] whitespace-nowrap text-muted-foreground">
						草稿
					</span>
				)}
				<ChevronDownIcon className="ml-auto size-4 flex-none text-muted-foreground" />
			</Link>
			{!readOnly && (
				<Button
					variant={unsaved ? "primary" : "default"}
					disabled={save.isPending || (!dirty && version > 0)}
					onClick={onSave}
				>
					{save.isPending ? "保存中…" : "保存"}
					<Kbd
						className={cn(
							unsaved &&
								"border-primary-foreground/20 bg-primary-foreground/10 text-primary-foreground",
						)}
					>
						{shortcutText("canvas-save")}
					</Kbd>
				</Button>
			)}
			<ModeSegmented mode={mode} onMode={onMode} />
			<Button variant="default" title="查看校验结果" onClick={onShowChecks}>
				<ShieldCheckIcon className="size-4" />
				{validation}
			</Button>
			<Tooltip>
				<TooltipTrigger
					render={
						<Button
							variant={runButtonVariant({ unsaved, inspectorOpen, readOnly })}
							disabled={readOnly}
							onClick={onRun}
						/>
					}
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
				<WandSparklesIcon />
			</ToolButton>
		</>
	);
}
