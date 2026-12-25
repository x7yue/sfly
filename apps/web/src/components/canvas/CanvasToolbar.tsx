import { Toolbar } from "@base-ui/react/toolbar";
import { type Annotation, type AnnotationColor, annotationColor } from "@sfly/schema";
import { type ReactNode, useState } from "react";
import { cn } from "#/lib/cn";
import { ANNOTATION_COLOR_LABEL } from "#/lib/copy";
import { untrustedPlain } from "#/lib/untrusted-text";
import { ChevronDownIcon, GroupIcon } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { AnnotationColorPicker } from "./AnnotationColorPicker";
import { ToolButton } from "./CanvasDock";
import type { AnnotationEdit } from "./context";

/**
 * 画布上的浮动工具条：贴着选中的注释框或一组节点，放在画布坐标里（跟着平移缩放走），
 * 再按缩放比例反向缩放，屏幕上始终是工具条本来的大小。`origin` 是贴着的那个角（缩放以它为原点）。
 * 按钮和底部工具条的是同一种（`ToolButton`）；工具条是一个 Tab 停靠点，← → 在按钮之间移动。
 */
function FloatingToolbar({
	label,
	origin,
	className,
	children,
}: {
	label: string;
	origin: "bottom-left" | "bottom";
	className?: string;
	children: ReactNode;
}) {
	return (
		<Toolbar.Root
			aria-label={label}
			// nopan / nodrag：在工具条上按住拖动不平移画布、不拖动节点。
			className={cn(
				"nopan nodrag pointer-events-auto flex w-max items-center gap-0.5 rounded-lg border border-border-strong bg-secondary p-0.75 shadow-menu",
				"[scale:calc(1/var(--canvas-zoom))]",
				origin === "bottom-left" ? "origin-bottom-left" : "origin-bottom",
				className,
			)}
		>
			{children}
		</Toolbar.Root>
	);
}

/** 颜色按钮：当前颜色的色块，点开是颜色选择，选了就关上。 */
function ColorButton({
	color,
	onChange,
}: {
	color: AnnotationColor;
	onChange(color: AnnotationColor): void;
}) {
	const [open, setOpen] = useState(false);
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<Tooltip>
				<TooltipTrigger
					render={
						<PopoverTrigger
							render={
								<Toolbar.Button
									aria-label={`颜色：${ANNOTATION_COLOR_LABEL[color]}`}
									className="flex h-7.5 cursor-pointer items-center gap-1 rounded-md px-1.5 text-ink-subtle hover:bg-muted hover:text-foreground data-popup-open:bg-muted data-popup-open:text-foreground [&_svg]:size-4"
								/>
							}
						/>
					}
				>
					<span
						data-annotation-color={color}
						className="size-3.5 rounded-full bg-canvas-annotation-swatch forced-color-adjust-none"
					/>
					<ChevronDownIcon />
				</TooltipTrigger>
				<TooltipContent>颜色</TooltipContent>
			</Tooltip>
			<PopoverContent align="start" sideOffset={6} className="p-2">
				<AnnotationColorPicker
					aria-label="颜色"
					value={color}
					onChange={(next) => {
						setOpen(false);
						onChange(next);
					}}
				/>
			</PopoverContent>
		</Popover>
	);
}

/** 选中注释框时，框外标题后面的工具条：颜色。删除注释框只在检查器里（#818）。 */
export function AnnotationToolbar({
	annotation,
	edit,
}: {
	annotation: Annotation;
	edit: AnnotationEdit;
}) {
	return (
		<FloatingToolbar
			label={`注释框 ${untrustedPlain(annotation.title)} 的工具条`}
			origin="bottom-left"
		>
			<ColorButton
				color={annotationColor(annotation)}
				onChange={(color) => edit.setColor(annotation.id, color)}
			/>
		</FloatingToolbar>
	);
}

/**
 * 选中几个节点时，贴在它们上方居中的工具条：用它们新建注释框（新建注释框只有这一处，#818）。
 * 键盘：Shift + 方向键加选，焦点在节点卡片上时 Tab 到这里（工具条在 DOM 里排在节点之后）。
 */
export function SelectionToolbar({ ids, edit }: { ids: readonly string[]; edit: AnnotationEdit }) {
	return (
		<FloatingToolbar
			label="选中节点的工具条"
			origin="bottom"
			className="-translate-x-1/2 -translate-y-full"
		>
			<ToolButton label="新建注释框" onClick={() => edit.create(ids)}>
				<GroupIcon />
			</ToolButton>
		</FloatingToolbar>
	);
}
