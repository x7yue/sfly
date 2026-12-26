import { Dialog as SheetPrimitive } from "@base-ui/react/dialog";
import type * as React from "react";
import { createContext, useContext } from "react";
import { cn } from "#/lib/cn";
import { Button } from "@/components/ui/button";
import { Dialog, useMarkEdited } from "@/components/ui/dialog";
import { XIcon } from "@/components/ui/icon";
import { BACKDROP_MOTION } from "@/components/ui/overlay";

/** 抽屉装在哪个容器里（给了就绝对定位在容器内，遮罩只盖住容器；不给时 portal 到 body、固定定位盖住整个窗口）。 */
const SheetContainerContext = createContext<HTMLElement | null | undefined>(undefined);

/** 抽屉（Base UI Dialog）：焦点与点遮罩关闭的规则同 Dialog（输入过东西后点遮罩不关闭）。 */
function Sheet({
	container,
	...props
}: React.ComponentProps<typeof Dialog> & { container?: HTMLElement | null }) {
	return (
		<SheetContainerContext.Provider value={container}>
			<Dialog data-slot="sheet" {...props} />
		</SheetContainerContext.Provider>
	);
}

function SheetTrigger({ ...props }: SheetPrimitive.Trigger.Props) {
	return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />;
}

function SheetClose({ ...props }: SheetPrimitive.Close.Props) {
	return <SheetPrimitive.Close data-slot="sheet-close" {...props} />;
}

function SheetPortal({ ...props }: SheetPrimitive.Portal.Props) {
	return <SheetPrimitive.Portal data-slot="sheet-portal" {...props} />;
}

function SheetOverlay({
	className,
	contained = false,
	...props
}: SheetPrimitive.Backdrop.Props & { contained?: boolean }) {
	return (
		<SheetPrimitive.Backdrop
			data-slot="sheet-overlay"
			className={cn(
				contained ? "absolute" : "fixed",
				// 遮罩在抽屉之下：抽屉本体 z-overlay(50)，遮罩 z-drawer(40)（都在页面内容之上）
				"inset-0 z-(--z-drawer) bg-scrim",
				BACKDROP_MOTION,
				className,
			)}
			{...props}
		/>
	);
}

function SheetContent({
	className,
	children,
	side = "right",
	showCloseButton = true,
	onInput,
	...props
}: SheetPrimitive.Popup.Props & {
	side?: "top" | "right" | "bottom" | "left";
	showCloseButton?: boolean;
}) {
	const markEdited = useMarkEdited();
	const container = useContext(SheetContainerContext);
	const contained = container != null;
	return (
		<SheetPortal container={container ?? undefined}>
			<SheetOverlay contained={contained} />
			<SheetPrimitive.Popup
				data-slot="sheet-content"
				data-side={side}
				className={cn(
					contained ? "absolute" : "fixed",
					// 装在容器里（画布凹槽）的抽屉铺满凹槽本身（凹槽四边已经内缩 9）；portal 到窗口的浮层（fixed）四边离视口留 8（R6），
					// 并给同心圆角（半径 20，右上关闭钮离角 12 → 20 − 12 = 8，与关闭钮的 8 同心），裁掉溢出。
					"z-(--z-overlay) flex flex-col bg-card text-body text-foreground transition-[opacity,translate] duration-(--dur-3) ease-out data-ending-style:opacity-0 data-ending-style:duration-(--dur-1) data-starting-style:opacity-0 data-[side=bottom]:origin-bottom data-[side=left]:origin-left data-[side=right]:origin-right data-[side=top]:origin-top",
					contained
						? "border-border-strong shadow-menu data-[side=bottom]:inset-x-0 data-[side=bottom]:bottom-0 data-[side=bottom]:h-auto data-[side=bottom]:border-t data-[side=bottom]:data-ending-style:translate-y-[2.5rem] data-[side=bottom]:data-starting-style:translate-y-[2.5rem] data-[side=left]:inset-y-0 data-[side=left]:left-0 data-[side=left]:h-full data-[side=left]:w-(--drawer-w) data-[side=left]:max-w-full data-[side=left]:border-r data-[side=left]:data-ending-style:translate-x-[-2.5rem] data-[side=left]:data-starting-style:translate-x-[-2.5rem] data-[side=right]:inset-y-0 data-[side=right]:right-0 data-[side=right]:h-full data-[side=right]:w-(--drawer-w) data-[side=right]:max-w-full data-[side=right]:border-l data-[side=right]:data-ending-style:translate-x-[2.5rem] data-[side=right]:data-starting-style:translate-x-[2.5rem] data-[side=top]:inset-x-0 data-[side=top]:top-0 data-[side=top]:h-auto data-[side=top]:border-b data-[side=top]:data-ending-style:translate-y-[-2.5rem] data-[side=top]:data-starting-style:translate-y-[-2.5rem]"
						: "overflow-hidden rounded-xl shadow-menu data-[side=bottom]:inset-x-2 data-[side=bottom]:bottom-2 data-[side=bottom]:h-auto data-[side=bottom]:data-ending-style:translate-y-[2.5rem] data-[side=bottom]:data-starting-style:translate-y-[2.5rem] data-[side=left]:inset-y-2 data-[side=left]:left-2 data-[side=left]:h-auto data-[side=left]:w-(--drawer-w) data-[side=left]:max-w-full data-[side=left]:data-ending-style:translate-x-[-2.5rem] data-[side=left]:data-starting-style:translate-x-[-2.5rem] data-[side=right]:inset-y-2 data-[side=right]:right-2 data-[side=right]:h-auto data-[side=right]:w-(--drawer-w) data-[side=right]:max-w-full data-[side=right]:data-ending-style:translate-x-[2.5rem] data-[side=right]:data-starting-style:translate-x-[2.5rem] data-[side=top]:inset-x-2 data-[side=top]:top-2 data-[side=top]:h-auto data-[side=top]:data-ending-style:translate-y-[-2.5rem] data-[side=top]:data-starting-style:translate-y-[-2.5rem]",
					className,
				)}
				onInput={(event) => {
					markEdited();
					onInput?.(event);
				}}
				{...props}
			>
				{children}
				{showCloseButton && (
					<SheetPrimitive.Close
						data-slot="sheet-close"
						aria-label="关闭"
						render={<Button variant="ghost" className="absolute top-3 right-3" size="icon-sm" />}
					>
						<XIcon />
					</SheetPrimitive.Close>
				)}
			</SheetPrimitive.Popup>
		</SheetPortal>
	);
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="sheet-header"
			className={cn("flex flex-col gap-2 border-b border-border px-5 pt-4 pr-12 pb-3", className)}
			{...props}
		/>
	);
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="sheet-footer"
			className={cn("mt-auto flex items-center gap-2 border-t border-border px-5 py-3", className)}
			{...props}
		/>
	);
}

function SheetTitle({ className, ...props }: SheetPrimitive.Title.Props) {
	return (
		<SheetPrimitive.Title
			data-slot="sheet-title"
			className={cn("text-lead text-foreground", className)}
			{...props}
		/>
	);
}

function SheetDescription({ className, ...props }: SheetPrimitive.Description.Props) {
	return (
		<SheetPrimitive.Description
			data-slot="sheet-description"
			className={cn("text-meta text-ink-subtle", className)}
			{...props}
		/>
	);
}

export {
	Sheet,
	SheetTrigger,
	SheetClose,
	SheetContent,
	SheetHeader,
	SheetFooter,
	SheetTitle,
	SheetDescription,
};
