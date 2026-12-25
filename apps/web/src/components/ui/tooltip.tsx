import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import { cn } from "#/lib/cn";
import { POPUP_MOTION } from "@/components/ui/overlay";

/**
 * 提示（Base UI Tooltip，vibedesign 025 + 026 + popover-origin）：
 * - Provider 默认 delay 500ms + 相邻即显（Base UI 的 timeout 分组逻辑）；closeDelay 0。
 * - 浮层 sideOffset 8、collisionPadding 16、max-w-72（288）。
 * - 实心浮层底 --muted + --border-strong 描边，r-md 8，z-index 走 --z-tooltip（最高层）。
 * - 从触发器原点缩放展开（POPUP_MOTION），减少动效时不缩放。
 */
function TooltipProvider({ delay = 500, ...props }: TooltipPrimitive.Provider.Props) {
	return <TooltipPrimitive.Provider data-slot="tooltip-provider" delay={delay} {...props} />;
}

function Tooltip({ ...props }: TooltipPrimitive.Root.Props) {
	return <TooltipPrimitive.Root data-slot="tooltip" {...props} />;
}

function TooltipTrigger({ ...props }: TooltipPrimitive.Trigger.Props) {
	return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />;
}

function TooltipContent({
	className,
	side = "top",
	sideOffset = 8,
	align = "center",
	alignOffset = 0,
	children,
	...props
}: TooltipPrimitive.Popup.Props &
	Pick<TooltipPrimitive.Positioner.Props, "align" | "alignOffset" | "side" | "sideOffset">) {
	return (
		<TooltipPrimitive.Portal>
			<TooltipPrimitive.Positioner
				align={align}
				alignOffset={alignOffset}
				side={side}
				sideOffset={sideOffset}
				collisionPadding={16}
				className="isolate z-(--z-tooltip)"
			>
				<TooltipPrimitive.Popup
					data-slot="tooltip-content"
					className={cn(
						"z-(--z-tooltip) inline-flex w-fit max-w-72 origin-(--transform-origin) items-center gap-2 rounded-md border border-border-strong bg-muted px-2 py-1 text-caption text-foreground shadow-menu has-data-[slot=kbd]:pr-1 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-(--z-tooltip) **:data-[slot=kbd]:rounded-md",
						POPUP_MOTION,
						// 在相邻的触发器之间移动时（Base UI 标 data-instant）新提示直接出现、旧提示直接消失，不叠在一起淡入淡出
						"data-instant:transition-none",
						className,
					)}
					{...props}
				>
					{children}
					<TooltipPrimitive.Arrow className="z-(--z-tooltip) size-3 translate-y-[calc(-50%-2px)] rotate-45 rounded-sm bg-muted fill-muted data-[side=bottom]:top-0 data-[side=inline-end]:top-1/2! data-[side=inline-end]:-left-1 data-[side=inline-end]:-translate-y-1/2 data-[side=inline-start]:top-1/2! data-[side=inline-start]:-right-1 data-[side=inline-start]:-translate-y-1/2 data-[side=left]:top-1/2! data-[side=left]:-right-1 data-[side=left]:-translate-y-1/2 data-[side=right]:top-1/2! data-[side=right]:-left-1 data-[side=right]:-translate-y-1/2 data-[side=top]:-bottom-2" />
				</TooltipPrimitive.Popup>
			</TooltipPrimitive.Positioner>
		</TooltipPrimitive.Portal>
	);
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
