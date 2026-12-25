import { Separator as SeparatorPrimitive } from "@base-ui/react/separator";
import { cn } from "#/lib/cn";

/**
 * 分隔线（vibedesign / shadcn base-nova 对齐，MASTER-PLAN §4.3）：优先用 `@base-ui/react/separator`，
 * 横向 1px --border 线、纵向 1px 线；`inset` 是否在两端留出与容器内边距一致的缩进。
 * 全仓不再手写 `h-px w-full bg-*` 或 `<hr>`（Markdown 渲染器的 `<hr>` 除外，见 design-rules-spacing C2）。
 */
function Separator({
	className,
	orientation = "horizontal",
	inset = false,
	...props
}: SeparatorPrimitive.Props & { inset?: boolean }) {
	return (
		<SeparatorPrimitive
			data-slot="separator"
			orientation={orientation}
			className={cn(
				"shrink-0 bg-border",
				orientation === "horizontal" ? "h-px w-full" : "h-full w-px",
				inset && (orientation === "horizontal" ? "mx-2" : "my-2"),
				className,
			)}
			{...props}
		/>
	);
}

export { Separator };
