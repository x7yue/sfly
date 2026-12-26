import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { cn } from "#/lib/cn";
import { MENU_SURFACE, POPUP_MOTION } from "@/components/ui/overlay";

/**
 * 弹出层（Base UI Popover）：Esc 与点外面关闭，关闭后焦点回到打开前的元素。
 * 默认贴着 Trigger（sideOffset 8、collisionPadding 16、max-h 随 --available-height，vibedesign 026）；
 * `anchor` 可以换成任意元素或虚拟元素（例如画布上松开鼠标的位置）。
 * 从触发器原点展开（origin-(--transform-origin) + POPUP_MOTION）。
 */
function Popover({ ...props }: PopoverPrimitive.Root.Props) {
	return <PopoverPrimitive.Root data-slot="popover" {...props} />;
}

function PopoverTrigger({ ...props }: PopoverPrimitive.Trigger.Props) {
	return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />;
}

function PopoverContent({
	className,
	align = "center",
	alignOffset = 0,
	side = "bottom",
	sideOffset = 8,
	anchor,
	...props
}: PopoverPrimitive.Popup.Props &
	Pick<
		PopoverPrimitive.Positioner.Props,
		"align" | "alignOffset" | "side" | "sideOffset" | "anchor"
	>) {
	return (
		<PopoverPrimitive.Portal>
			<PopoverPrimitive.Positioner
				align={align}
				alignOffset={alignOffset}
				side={side}
				sideOffset={sideOffset}
				anchor={anchor}
				collisionPadding={16}
				className="isolate z-(--z-overlay)"
			>
				<PopoverPrimitive.Popup
					data-slot="popover-content"
					className={cn(
						"z-(--z-overlay) max-h-(--available-height) origin-(--transform-origin) overflow-hidden",
						MENU_SURFACE,
						POPUP_MOTION,
						className,
					)}
					{...props}
				/>
			</PopoverPrimitive.Positioner>
		</PopoverPrimitive.Portal>
	);
}

function PopoverClose({ ...props }: PopoverPrimitive.Close.Props) {
	return <PopoverPrimitive.Close data-slot="popover-close" {...props} />;
}

export { Popover, PopoverClose, PopoverTrigger, PopoverContent };
