import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import type * as React from "react";
import { cn } from "#/lib/cn";
import { CheckIcon, ChevronRightIcon } from "@/components/ui/icon";
import {
	MENU_POPUP_CLASS,
	MenuItemText,
	type MenuItemVariant,
	menuItemClass,
} from "@/components/ui/menu-item";

/**
 * 下拉菜单（Base UI Menu，有 Trigger）。外观与右键菜单（ContextMenu）同一套（`menu-item.tsx`）。
 * 默认不是模态：打开时页面照常滚动，点菜单外面一下就作用到点到的地方，与右键菜单一致。
 * 浮层避让（vibedesign 026）：sideOffset 8、collisionPadding 16、max-h 走 --available-height；
 * 子菜单安全区（vibedesign 002）：SubmenuTrigger 开 220ms / 关 360ms，Base UI 自带安全三角。
 */
function DropdownMenu({ modal = false, ...props }: MenuPrimitive.Root.Props) {
	return <MenuPrimitive.Root data-slot="dropdown-menu" modal={modal} {...props} />;
}

function DropdownMenuPortal({ ...props }: MenuPrimitive.Portal.Props) {
	return <MenuPrimitive.Portal data-slot="dropdown-menu-portal" {...props} />;
}

function DropdownMenuTrigger({ ...props }: MenuPrimitive.Trigger.Props) {
	return <MenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props} />;
}

function DropdownMenuContent({
	align = "start",
	alignOffset = 0,
	side = "bottom",
	sideOffset = 8,
	className,
	...props
}: MenuPrimitive.Popup.Props &
	Pick<MenuPrimitive.Positioner.Props, "align" | "alignOffset" | "side" | "sideOffset">) {
	return (
		<MenuPrimitive.Portal>
			<MenuPrimitive.Positioner
				className="isolate z-(--z-overlay) outline-none"
				align={align}
				alignOffset={alignOffset}
				side={side}
				sideOffset={sideOffset}
				collisionPadding={16}
			>
				<MenuPrimitive.Popup
					data-slot="dropdown-menu-content"
					className={cn(MENU_POPUP_CLASS, "w-(--anchor-width)", className)}
					{...props}
				/>
			</MenuPrimitive.Positioner>
		</MenuPrimitive.Portal>
	);
}

function DropdownMenuGroup({ ...props }: MenuPrimitive.Group.Props) {
	return <MenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />;
}

function DropdownMenuLabel({ className, ...props }: MenuPrimitive.GroupLabel.Props) {
	return (
		<MenuPrimitive.GroupLabel
			data-slot="dropdown-menu-label"
			className={cn("px-3 py-2 text-caption text-muted-foreground", className)}
			{...props}
		/>
	);
}

/**
 * 菜单项。
 * - `disabledReason`：做不了的原因。给了就禁用，原因显示在文字下面（也读给读屏用户）。
 * - `variant="danger"`：归档、删除等破坏性操作。
 */
function DropdownMenuItem({
	className,
	variant = "default",
	disabledReason,
	disabled,
	children,
	...props
}: MenuPrimitive.Item.Props & {
	variant?: MenuItemVariant;
	disabledReason?: string | null | undefined;
}) {
	const reason = disabledReason || undefined;
	return (
		<MenuPrimitive.Item
			data-slot="dropdown-menu-item"
			disabled={disabled || reason !== undefined}
			className={menuItemClass(variant, className)}
			{...props}
		>
			<MenuItemText reason={reason}>{children}</MenuItemText>
		</MenuPrimitive.Item>
	);
}

function DropdownMenuSub({ ...props }: MenuPrimitive.SubmenuRoot.Props) {
	return <MenuPrimitive.SubmenuRoot data-slot="dropdown-menu-sub" {...props} />;
}

function DropdownMenuSubTrigger({
	className,
	children,
	delay = 220,
	closeDelay = 360,
	...props
}: MenuPrimitive.SubmenuTrigger.Props) {
	return (
		<MenuPrimitive.SubmenuTrigger
			data-slot="dropdown-menu-sub-trigger"
			delay={delay}
			closeDelay={closeDelay}
			className={menuItemClass("default", className)}
			{...props}
		>
			{children}
			<ChevronRightIcon className="ml-auto text-muted-foreground" />
		</MenuPrimitive.SubmenuTrigger>
	);
}

function DropdownMenuSubContent({
	align = "start",
	alignOffset = -8,
	side = "right",
	sideOffset = -8,
	className,
	...props
}: React.ComponentProps<typeof DropdownMenuContent>) {
	return (
		<DropdownMenuContent
			data-slot="dropdown-menu-sub-content"
			className={cn("w-auto min-w-40", className)}
			align={align}
			alignOffset={alignOffset}
			side={side}
			sideOffset={sideOffset}
			{...props}
		/>
	);
}

function DropdownMenuCheckboxItem({
	className,
	children,
	...props
}: MenuPrimitive.CheckboxItem.Props) {
	return (
		<MenuPrimitive.CheckboxItem
			data-slot="dropdown-menu-checkbox-item"
			className={menuItemClass("default", cn("relative pr-8", className))}
			{...props}
		>
			<span className="pointer-events-none absolute right-3 flex items-center justify-center text-(--primary)">
				<MenuPrimitive.CheckboxItemIndicator>
					<CheckIcon className="text-(--primary)" />
				</MenuPrimitive.CheckboxItemIndicator>
			</span>
			{children}
		</MenuPrimitive.CheckboxItem>
	);
}

function DropdownMenuRadioGroup({ ...props }: MenuPrimitive.RadioGroup.Props) {
	return <MenuPrimitive.RadioGroup data-slot="dropdown-menu-radio-group" {...props} />;
}

function DropdownMenuRadioItem({ className, children, ...props }: MenuPrimitive.RadioItem.Props) {
	return (
		<MenuPrimitive.RadioItem
			data-slot="dropdown-menu-radio-item"
			className={menuItemClass("default", cn("relative pr-8", className))}
			{...props}
		>
			<span className="pointer-events-none absolute right-3 flex items-center justify-center text-(--primary)">
				<MenuPrimitive.RadioItemIndicator>
					<CheckIcon className="text-(--primary)" />
				</MenuPrimitive.RadioItemIndicator>
			</span>
			{children}
		</MenuPrimitive.RadioItem>
	);
}

function DropdownMenuSeparator({ className, ...props }: MenuPrimitive.Separator.Props) {
	return (
		<MenuPrimitive.Separator
			data-slot="dropdown-menu-separator"
			className={cn("-mx-2 my-1 h-px bg-border", className)}
			{...props}
		/>
	);
}

export {
	DropdownMenu,
	DropdownMenuPortal,
	DropdownMenuTrigger,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuLabel,
	DropdownMenuItem,
	DropdownMenuCheckboxItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubTrigger,
	DropdownMenuSubContent,
};
