import { PaletteIcon } from "lucide-react";
import { isTheme, setTheme, THEME_OPTIONS, useTheme } from "#/lib/theme";
import {
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";

/**
 * 账号菜单里的「主题 ▸」子菜单（issue #1401 / D-01）：5 套主题的中文名 + 色板小样，默认极简白。
 * Base UI 的 RadioItem 给到 role="menuitemradio" 与 aria-checked；↑↓ 移动、Enter 选中、
 * Esc 只关子菜单并把焦点还给「主题」触发项（再 Esc 回到账号按钮）。
 * 色板小样的颜色在 styles/theme-swatch.css 里按 data-swatch 取所属主题的底 / 面 / 主操作色，
 * 不用嵌套 data-theme：zinc 没有覆盖块，嵌在别的主题里会继承成当前主题的颜色。
 */
export function ThemeMenu() {
	const theme = useTheme();
	const onValueChange = (value: unknown) => {
		if (isTheme(value)) setTheme(value);
	};
	return (
		<DropdownMenuSub>
			<DropdownMenuSubTrigger>
				<PaletteIcon />
				主题
			</DropdownMenuSubTrigger>
			<DropdownMenuSubContent>
				<DropdownMenuRadioGroup value={theme} onValueChange={onValueChange}>
					{THEME_OPTIONS.map((option) => (
						<DropdownMenuRadioItem
							key={option.id}
							value={option.id}
							data-theme-option={option.id}
							closeOnClick
						>
							<span
								aria-hidden
								data-swatch={option.id}
								className="flex flex-none items-center gap-0.5"
							>
								<span
									data-swatch-color="bg"
									className="size-3 rounded-full border border-border bg-(--swatch-bg)"
								/>
								<span
									data-swatch-color="surface"
									className="size-3 rounded-full border border-border bg-(--swatch-surface)"
								/>
								<span
									data-swatch-color="accent"
									className="size-3 rounded-full border border-border bg-(--swatch-accent)"
								/>
							</span>
							<span>{option.name}</span>
							<span className="font-mono text-caption text-fg-3">{option.id}</span>
							{option.isDefault && <span className="text-caption text-fg-3">默认</span>}
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuSubContent>
		</DropdownMenuSub>
	);
}
