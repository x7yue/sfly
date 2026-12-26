import { PreviewCard as PreviewCardPrimitive } from "@base-ui/react/preview-card";
import { cn } from "#/lib/cn";
import { MENU_SURFACE, POPUP_MOTION } from "@/components/ui/overlay";

/**
 * 悬停卡片（docs/DESIGN-SYSTEM.md §5，vibedesign 025）：基于 `@base-ui/react/preview-card` 的官方原语。
 * 默认 700ms 打开、300ms 宽限关闭（Base UI 自带间隙桥接：指针移向卡片时不关闭）。
 * 外观同菜单表面（--popover + border + r-lg 16 + shadow-menu），从触发器原点展开（POPUP_MOTION）。
 *
 *   <HoverCard>
 *     <HoverCardTrigger>…</HoverCardTrigger>
 *     <HoverCardContent side="bottom">…</HoverCardContent>
 *   </HoverCard>
 */
const HOVER_CARD_OPEN_DELAY = 700;
const HOVER_CARD_CLOSE_DELAY = 300;

function HoverCard({ ...props }: PreviewCardPrimitive.Root.Props) {
	return <PreviewCardPrimitive.Root data-slot="hover-card" {...props} />;
}

function HoverCardTrigger({
	delay = HOVER_CARD_OPEN_DELAY,
	closeDelay = HOVER_CARD_CLOSE_DELAY,
	...props
}: PreviewCardPrimitive.Trigger.Props) {
	return (
		<PreviewCardPrimitive.Trigger
			data-slot="hover-card-trigger"
			delay={delay}
			closeDelay={closeDelay}
			{...props}
		/>
	);
}

function HoverCardContent({
	className,
	side = "bottom",
	sideOffset = 8,
	align = "center",
	alignOffset = 0,
	...props
}: PreviewCardPrimitive.Popup.Props &
	Pick<PreviewCardPrimitive.Positioner.Props, "side" | "sideOffset" | "align" | "alignOffset">) {
	return (
		<PreviewCardPrimitive.Portal>
			<PreviewCardPrimitive.Positioner
				data-slot="hover-card-positioner"
				side={side}
				sideOffset={sideOffset}
				align={align}
				alignOffset={alignOffset}
				collisionPadding={16}
				className="isolate z-(--z-overlay)"
			>
				<PreviewCardPrimitive.Popup
					data-slot="hover-card-content"
					className={cn(
						"z-(--z-overlay) w-72 max-w-(--available-width) origin-(--transform-origin) overflow-hidden p-4",
						MENU_SURFACE,
						POPUP_MOTION,
						className,
					)}
					{...props}
				/>
			</PreviewCardPrimitive.Positioner>
		</PreviewCardPrimitive.Portal>
	);
}

export { HoverCard, HoverCardContent, HoverCardTrigger };
