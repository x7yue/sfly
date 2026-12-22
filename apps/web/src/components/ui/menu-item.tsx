import type { ReactNode } from "react";
import { cn } from "#/lib/cn";
import { MENU_SURFACE, POPUP_MOTION } from "@/components/ui/overlay";

/**
 * 下拉菜单（DropdownMenu）与右键菜单（ContextMenu）共用的外观（SPEC 5.7），两者看起来、用起来是同一种菜单：
 * - 玻璃 glass-72 + blur 20 + glass-border，r-lg 12，内边距 6，min-width 264。
 * - 菜单行 min-height 36（px-2.5 py-1.5 r-xs 6）：hover `hover-glass`；选中项 `selection` 底 + 右侧 ✓ `accent`；
 *   两行项（标题 + 副文 12/16 fg-3）自然高 50。
 * - 危险项只把文字换成 `danger`，高亮底色不变红。
 * - 禁用项不降整项的不透明度（「为什么做不了」是要读的说明）：文字退到三级、边框退到 disabled 色，原因单独一行 12px。
 */
export const MENU_POPUP_CLASS = cn(
	"z-50 max-h-(--available-height) min-w-66 origin-(--transform-origin) overflow-x-hidden overflow-y-auto p-1.5",
	MENU_SURFACE,
	"data-ending-style:duration-(--dur-fast)",
	POPUP_MOTION,
);

const MENU_ITEM_CLASS =
	"flex min-h-9 cursor-default items-center gap-2 rounded-xs px-2.5 py-1.5 text-body outline-hidden select-none data-highlighted:bg-hover-glass data-popup-open:bg-hover-glass data-disabled:cursor-not-allowed data-disabled:text-disabled-fg data-disabled:[&_svg]:text-disabled-fg [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.75";

export type MenuItemVariant = "default" | "danger";

export const menuItemClass = (
	variant: MenuItemVariant,
	className?: Parameters<typeof cn>[number],
) => cn(MENU_ITEM_CLASS, variant === "danger" && "text-danger", className);

/** 菜单项的文字；禁用原因写在下面一行，也读给读屏用户。 */
export function MenuItemText({ children, reason }: { children: ReactNode; reason?: string }) {
	return (
		<span className="flex min-w-0 flex-1 flex-col">
			<span className="flex items-center gap-2">{children}</span>
			{reason && <span className="text-caption text-fg-3">{reason}</span>}
		</span>
	);
}
