import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type * as React from "react";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { cn } from "#/lib/cn";
import { INLINE_LINK_CHILDREN } from "#/lib/inline-link";
import { Button } from "@/components/ui/button";
import { DIALOG_FOOTER_BUTTONS, pickDialogInitialFocus } from "@/components/ui/dialog-focus";
import { XIcon } from "@/components/ui/icon";
import { BACKDROP_MOTION, DIALOG_MOTION } from "@/components/ui/overlay";

/**
 * 模态弹窗（Base UI Dialog，docs/DESIGN-SYSTEM.md §5、§3.4）：遮罩 --scrim；实体浮层底 --popover + 1px --border，r-xl 20，--shadow-modal；
 * 宽 --dialog-w 560，top 96，max-h calc(100dvh - 96px)，内边距 24（p-6）。锁定焦点、Esc 关闭、关闭后焦点回到打开前的元素。结构：
 *
 *   <Dialog open={open} onOpenChange={setOpen}>
 *     <DialogContent>
 *       <form onSubmit={…}>                      // 可选；表单本身不占版面，三段照样排开
 *         <DialogHeader><DialogTitle>…</DialogTitle><DialogDescription>…</DialogDescription></DialogHeader>
 *         <DialogBody>…字段、列表…</DialogBody>  // 内容变高时只有这一段滚动，标题和按钮一直看得见
 *         <DialogFooter>…</DialogFooter>
 *       </form>
 *     </DialogContent>
 *   </Dialog>
 *
 * 默认焦点在**次按钮**上（「取消」「继续运行」这类，见 dialog-focus.ts）：回车不会误触主按钮或危险按钮。
 * 调用方给了 `initialFocus` 时以它为准。
 * 点遮罩关闭（`pointerDismiss`）：默认 "pristine"，在弹窗里输入过任何东西后点遮罩不再关闭，Esc 与「取消」照常；
 * 搜索类弹窗（命令面板）用 "always"；"never" 只能用按钮或 Esc 关闭。
 */
type PointerDismiss = "pristine" | "always" | "never";

/** 弹窗里输入过东西：之后点遮罩不再关闭（Sheet 也用）。 */
const EditedContext = createContext<() => void>(() => {});
export const useMarkEdited = () => useContext(EditedContext);

function Dialog({
	pointerDismiss = "pristine",
	disablePointerDismissal,
	onOpenChange,
	...props
}: DialogPrimitive.Root.Props & { pointerDismiss?: PointerDismiss }) {
	const [edited, setEdited] = useState(false);
	useEffect(() => {
		if (props.open) setEdited(false);
	}, [props.open]);
	const [markEdited] = useState(() => () => setEdited(true));
	return (
		<EditedContext.Provider value={markEdited}>
			<DialogPrimitive.Root
				data-slot="dialog"
				disablePointerDismissal={
					disablePointerDismissal ||
					pointerDismiss === "never" ||
					(pointerDismiss === "pristine" && edited)
				}
				onOpenChange={(open, details) => {
					if (open) setEdited(false);
					onOpenChange?.(open, details);
				}}
				{...props}
			/>
		</EditedContext.Provider>
	);
}

function DialogTrigger({ ...props }: DialogPrimitive.Trigger.Props) {
	return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({ ...props }: DialogPrimitive.Portal.Props) {
	return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

function DialogClose({ ...props }: DialogPrimitive.Close.Props) {
	return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

function DialogOverlay({ className, ...props }: DialogPrimitive.Backdrop.Props) {
	return (
		<DialogPrimitive.Backdrop
			data-slot="dialog-overlay"
			className={cn("fixed inset-0 isolate z-(--z-overlay) bg-scrim", BACKDROP_MOTION, className)}
			{...props}
		/>
	);
}

function DialogContent({
	className,
	children,
	showCloseButton = true,
	onInput,
	initialFocus,
	ref,
	...props
}: DialogPrimitive.Popup.Props & {
	showCloseButton?: boolean;
}) {
	const markEdited = useMarkEdited();
	// 默认焦点在自己的弹窗里找次按钮：用这个 popup 自己的 ref，不按文档顺序取第一个 dialog-content
	// （叠两层弹窗或还有残留节点时会找错弹窗）。调用方可能也传了 ref（命令面板用它把焦点交给搜索框）：
	// 两个都要接上，否则 popupRef 是空的，默认焦点退回 Base UI 的第一个可聚焦元素。
	const popupRef = useRef<HTMLDivElement>(null);
	const setPopupRef = useCallback(
		(node: HTMLDivElement | null) => {
			popupRef.current = node;
			if (typeof ref === "function") return ref(node);
			if (ref) ref.current = node;
		},
		[ref],
	);
	return (
		<DialogPortal>
			<DialogOverlay />
			<DialogPrimitive.Popup
				ref={setPopupRef}
				data-slot="dialog-content"
				// 没有 DialogBody 的弹窗内容过高时整个弹窗滚动，按钮行贴在底边（DialogFooter 是 sticky）。
				// 包住整个弹窗的 form（里面有标题）不占版面（display: contents），标题、主体、按钮直接是这一列的三段；
				// 只包一行字段的 form 照常排版。
				// 水平居中用 inset-x-0 + mx-auto 而不是 translate：减少动效时进出场的 translate 会被清掉。
				className={cn(
					"fixed inset-x-0 top-24 z-(--z-overlay) mx-auto flex max-h-[calc(100dvh-96px)] w-(--dialog-w) max-w-[calc(100vw-64px)] flex-col gap-4 overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover p-6 text-body text-popover-foreground shadow-modal outline-none [&>form:has(>[data-slot=dialog-header])]:contents",
					DIALOG_MOTION,
					className,
				)}
				initialFocus={
					initialFocus !== undefined ? initialFocus : () => pickDialogInitialFocus(popupRef.current)
				}
				onInput={(event) => {
					markEdited();
					onInput?.(event);
				}}
				{...props}
			>
				{children}
				{showCloseButton && (
					<DialogPrimitive.Close
						data-slot="dialog-close"
						aria-label="关闭"
						render={
							<Button
								variant="ghost"
								className="absolute top-4 right-4 rounded-sm"
								size="icon-sm"
							/>
						}
					>
						<XIcon />
					</DialogPrimitive.Close>
				)}
			</DialogPrimitive.Popup>
		</DialogPortal>
	);
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="dialog-header"
			className={cn("flex shrink-0 flex-col gap-2", className)}
			{...props}
		/>
	);
}

/**
 * 弹窗的主体：标题与按钮之间唯一滚动的一段，上下还有内容时边缘出现阴影。子元素之间是 12px 间距。
 */
function DialogBody({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="dialog-body"
			// 阴影画在主体自己的 ::before / ::after 上（sticky 贴在滚动区两端），按滚动状态显隐。
			// 它们也是 flex 项：-mb-4 / -mt-4 抵掉自身 16px 高度和 16px 间距，不占版面。
			className={cn(
				"-mx-6 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-6 [container-type:scroll-state]",
				"before:pointer-events-none before:sticky before:top-0 before:z-1 before:-mx-6 before:-mb-4 before:h-4 before:shrink-0 before:bg-linear-to-b before:from-scrim before:to-transparent before:opacity-0 before:transition-opacity",
				"after:pointer-events-none after:sticky after:bottom-0 after:z-1 after:-mx-6 after:-mt-4 after:h-4 after:shrink-0 after:bg-linear-to-t after:from-scrim after:to-transparent after:opacity-0 after:transition-opacity",
				"[@container_scroll-state(scrollable:top)]:before:opacity-100 [@container_scroll-state(scrollable:bottom)]:after:opacity-100",
				className,
			)}
			{...props}
		/>
	);
}

function DialogFooter({
	className,
	showCloseButton = false,
	children,
	...props
}: React.ComponentProps<"div"> & {
	showCloseButton?: boolean;
}) {
	return (
		<div
			data-slot="dialog-footer"
			// 铺到弹窗的左右与下边缘（负外边距抵掉弹窗内边距 p-6），sticky 贴的是弹窗的内边缘，所以 bottom 也要抵掉内边距。
			className={cn(
				"sticky -bottom-6 -mx-6 -mb-6 flex shrink-0 items-center justify-end gap-2 px-6 pt-1 pb-6",
				className,
			)}
			{...props}
		>
			{children}
			{showCloseButton && (
				<DialogPrimitive.Close render={<Button variant="ghost" />}>关闭</DialogPrimitive.Close>
			)}
		</div>
	);
}

function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
	return (
		<DialogPrimitive.Title
			data-slot="dialog-title"
			className={cn("pr-8 text-lead text-foreground", className)}
			{...props}
		/>
	);
}

/** 弹窗说明：决定后果的信息，用 13px 正文、二级文字（不是 12px 的辅助说明）。 */
function DialogDescription({ className, ...props }: DialogPrimitive.Description.Props) {
	return (
		<DialogPrimitive.Description
			data-slot="dialog-description"
			className={cn("text-meta text-pretty text-ink-subtle", INLINE_LINK_CHILDREN, className)}
			{...props}
		/>
	);
}

export {
	DIALOG_FOOTER_BUTTONS,
	Dialog,
	DialogBody,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogOverlay,
	DialogPortal,
	DialogTitle,
	DialogTrigger,
};
