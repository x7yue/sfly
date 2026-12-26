import { cn } from "#/lib/cn";
import type { KeyLabel } from "#/lib/shortcuts";

/**
 * 一个按键（docs/DESIGN-SYSTEM.md §5）：高 24（h-6）· r-sm 4 · mono 12/16 · 底 --secondary · 边 --border-strong · 字 --ink-subtle · 左右 4；
 * 宽 = max(24, 文本 + 8)。内容只能是注册表给出的按键文字（见 KeyLabel），不能写死：`<Kbd>Ctrl S</Kbd>` 会报
 * TS2745（「expects type 'KeyLabel'」），改用 shortcutText / shortcutKeys。
 */
function Kbd({
	className,
	...props
}: Omit<React.ComponentProps<"kbd">, "children"> & { children: KeyLabel }) {
	return (
		<kbd
			data-slot="kbd"
			className={cn(
				"pointer-events-none inline-grid h-6 min-w-6 place-items-center rounded-sm border border-border-strong bg-secondary px-1 font-mono text-mono-sm text-ink-subtle select-none [&_svg:not([class*='size-'])]:size-3",
				className,
			)}
			{...props}
		/>
	);
}

function KbdGroup({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<kbd
			data-slot="kbd-group"
			className={cn("inline-flex items-center gap-1", className)}
			{...props}
		/>
	);
}

export { Kbd, KbdGroup };
