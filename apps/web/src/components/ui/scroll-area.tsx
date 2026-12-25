import { ScrollArea as ScrollAreaPrimitive } from "@base-ui/react/scroll-area";
import type * as React from "react";
import { cn } from "#/lib/cn";

/**
 * 滚动区（MASTER-PLAN §0.4 / vibedesign 032）：基于 `@base-ui/react/scroll-area` 的官方原语，
 * 不手写 JS 模拟滚动条。原生滚动（滚轮、触控板、键盘、页面内查找、焦点滚动照常），
 * 滚动条由 Base UI 给出 8px 命中区 + --border-strong 细拇指（圆角 rounded-full）。
 * 少内容时不显示滚动条；`scrollbar-gutter: stable` 由使用方或全局保留。
 *
 *   <ScrollArea className="max-h-80">
 *     <div className="p-4">…</div>
 *   </ScrollArea>
 */
function ScrollArea({
	className,
	children,
	viewportClassName,
	...props
}: React.ComponentProps<typeof ScrollAreaPrimitive.Root> & {
	viewportClassName?: string;
}) {
	return (
		<ScrollAreaPrimitive.Root
			data-slot="scroll-area"
			className={cn("relative overflow-hidden", className)}
			{...props}
		>
			<ScrollAreaPrimitive.Viewport
				data-slot="scroll-area-viewport"
				className={cn("size-full rounded-[inherit] outline-none", viewportClassName)}
			>
				{children}
			</ScrollAreaPrimitive.Viewport>
			<ScrollAreaPrimitive.Scrollbar
				data-slot="scroll-area-scrollbar"
				orientation="vertical"
				className="z-(--z-sticky) flex w-2 touch-none pr-px pl-px transition-opacity data-[hidden]:opacity-0"
			>
				<ScrollAreaPrimitive.Thumb
					data-slot="scroll-area-thumb"
					className="relative flex-1 rounded-full bg-border-strong transition-colors hover:bg-input"
				/>
			</ScrollAreaPrimitive.Scrollbar>
			<ScrollAreaPrimitive.Scrollbar
				data-slot="scroll-area-scrollbar"
				orientation="horizontal"
				className="z-(--z-sticky) flex h-2 touch-none flex-col pt-px pb-px transition-opacity data-[hidden]:opacity-0"
			>
				<ScrollAreaPrimitive.Thumb
					data-slot="scroll-area-thumb"
					className="relative flex-1 rounded-full bg-border-strong transition-colors hover:bg-input"
				/>
			</ScrollAreaPrimitive.Scrollbar>
			<ScrollAreaPrimitive.Corner />
		</ScrollAreaPrimitive.Root>
	);
}

export { ScrollArea };
