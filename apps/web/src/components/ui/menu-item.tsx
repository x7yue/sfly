import type { ReactNode } from "react";
import { cn } from "#/lib/cn";
import { MENU_SURFACE, POPUP_MOTION } from "@/components/ui/overlay";

/**
 * 下拉菜单（DropdownMenu）与右键菜单（ContextMenu）共用的外观（docs/DESIGN-SYSTEM.md §5，vibedesign popover-origin + 026）：
 * - 实心浮层底 --popover + 1px --border，r-lg 16，内边距 8（p-2），min-width 256（min-w-64），max-h 随 --available-height。
 * - 原点展开（origin-(--transform-origin) + POPUP_MOTION）；z-index 走 --z-overlay。
 * - 菜单行 min-height 36（px-3 py-2，r-md 8）：highlighted / 子菜单打开时 `accent` 底；选中项 ✓ 用 --primary；
 *   两行项（标题 + 副文 12/16 muted-foreground）自然高。
 * - 危险项只把文字换成 `danger`，高亮底色不变红。
 * - 禁用项不降整项的不透明度：文字退到 disabled-fg，原因单独一行 12px。
 * - 同心：面板 16 − 内边距 8 = 行 8 ✓。
 */
export const MENU_POPUP_CLASS = cn(
	"z-(--z-overlay) max-h-(--available-height) min-w-64 origin-(--transform-origin) overflow-x-hidden overflow-y-auto p-2",
	MENU_SURFACE,
	POPUP_MOTION,
);

const MENU_ITEM_CLASS =
	"flex min-h-9 cursor-default items-center gap-2 rounded-md px-3 py-2 text-body outline-hidden select-none data-highlighted:bg-accent data-popup-open:bg-accent data-disabled:cursor-not-allowed data-disabled:text-disabled-fg data-disabled:[&_svg]:text-disabled-fg [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4";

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
			{reason && <span className="text-caption text-muted-foreground">{reason}</span>}
		</span>
	);
}
