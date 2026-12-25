import { cn } from "#/lib/cn";
import type { KeyLabel } from "#/lib/shortcuts";

/**
 * 一个按键（SPEC 5.4）：高 22 · r-xs 6 · mono 12/16 · 底 raised · 边 border-strong · 字 fg-2 · 左右 6；
 * 宽 = max(22, 文本 + 12)。内容只能是注册表给出的按键文字（见 KeyLabel），不能写死：`<Kbd>Ctrl S</Kbd>` 会报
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
				"pointer-events-none inline-grid h-5.5 min-w-5.5 place-items-center rounded-sm border border-border-strong bg-secondary px-1.5 font-mono text-mono-sm text-ink-subtle select-none [&_svg:not([class*='size-'])]:size-3.25",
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
