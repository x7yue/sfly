import type { ComponentProps } from "react";
import { cn } from "#/lib/cn";

/**
 * React Flow UI 的 BaseNode（https://reactflow.dev/ui/components/base-node，拉取后按设计体系改写）：
 * 画布节点卡片的外壳。选中由 React Flow 给外层 `.react-flow__node` 加 `.selected`，这里用
 * `in-[.selected]:` 变体把描边换成 accent 的 `--sw-select`（1.5px）并加 `--shadow-sel` 光晕（docs/design/iris/M4-spec/pages-core.md 的第 2.1 节）。
 * 卡片自己的描边不变：执行中的青色、失败的红色选中后照样看得见；悬停（`hover:border-border-field`）也不盖掉选中描边；
 * 键盘焦点环再往外一圈（NodeCard 的 `outline-offset`）。
 * 强制颜色模式下 box-shadow 没有了，改画隔开一圈的 `Highlight` 轮廓（styles/app.css）。
 * 尺寸由使用方给出（编排画布的几何常量在 components/canvas/geometry.ts）。
 */
export function BaseNode({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			data-slot="base-node"
			className={cn(
				"relative border border-border bg-raised-2 text-fg-1 transition-[border-color,box-shadow,opacity] duration-(--dur-base) ease-out hover:border-border-strong",
				"in-[.selected]:border-accent in-[.selected]:border-[length:var(--sw-select)]! in-[.selected]:shadow-(--shadow-sel) in-[.selected]:hover:border-accent",
				className,
			)}
			{...props}
		/>
	);
}

/** 卡片标题行。 */
export function BaseNodeHeader({ className, ...props }: ComponentProps<"header">) {
	return (
		<header
			data-slot="base-node-header"
			className={cn("flex items-center gap-1.75 whitespace-nowrap", className)}
			{...props}
		/>
	);
}

/** 卡片标题（不可选中文字，像原生应用）。 */
export function BaseNodeHeaderTitle({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			data-slot="base-node-title"
			className={cn("truncate font-medium select-none", className)}
			{...props}
		/>
	);
}

export function BaseNodeContent({ className, ...props }: ComponentProps<"div">) {
	return <div data-slot="base-node-content" className={cn("min-w-0", className)} {...props} />;
}
