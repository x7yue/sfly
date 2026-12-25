import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cn } from "#/lib/cn";

/**
 * 整行可点的列表行（docs/DESIGN-SYSTEM.md §5：收口业务里裸 `<button>` 的极薄封装）：
 * 时间线行、日志行、大纲行、动作表行、工作台列表行共用。
 * - 高度走 4px 刻度：`default` 36（h-9）/ `compact` 32（h-8）/ `comfortable` 48（h-12），调用方可用 className 覆盖。
 * - 默认透明底，hover 用 --accent 底，`aria-current` / `aria-selected` / `data-selected` 选中时走 `selected-row`（--selection 底 + 2px --primary 左条）。
 * - 禁用只退文字色到 disabled-fg，不降整块不透明度；焦点环沿用全局 :focus-visible。
 * - 整行是按钮：里面不要嵌套可聚焦的可交互元素（链接、按钮），只要用 `render={<Link />}` 换元素。
 */
export type RowButtonSize = "compact" | "default" | "comfortable";

const ROW_BUTTON_BASE =
	"relative flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-3 text-left text-body text-ink-subtle transition-colors outline-none select-none hover:bg-accent hover:text-foreground aria-selected:selected-row aria-current:selected-row data-selected:selected-row data-selected:text-foreground disabled:cursor-not-allowed disabled:text-disabled-fg disabled:hover:bg-transparent";

const ROW_BUTTON_SIZE: Record<RowButtonSize, string> = {
	compact: "h-8 text-meta",
	default: "h-9 text-body",
	comfortable: "h-12",
};

function RowButton({
	className,
	size = "default",
	...props
}: ButtonPrimitive.Props & { size?: RowButtonSize }) {
	return (
		<ButtonPrimitive
			data-slot="row-button"
			className={cn(ROW_BUTTON_BASE, ROW_BUTTON_SIZE[size], className)}
			{...props}
		/>
	);
}

export { RowButton, ROW_BUTTON_BASE, ROW_BUTTON_SIZE };
