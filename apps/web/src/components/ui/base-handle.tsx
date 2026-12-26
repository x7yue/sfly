import { Handle } from "@xyflow/react";
import type { ComponentProps } from "react";
import { cn } from "#/lib/cn";

/**
 * React Flow UI 的 BaseHandle（https://reactflow.dev/ui/components/base-handle，拉取后按设计体系改写）：
 * 端口常显的小圆点。`data-state`：
 *   connected  已连接——实心
 *   open       链尾，可以从这里拖线连到另一个节点——虚线空心
 *   idle       未连接——空心
 * 调度端口（`variant="dispatch"`）是信号色描边的菱形。位置与尺寸由使用方以 style 给出（6px，docs/design/iris/M4-spec/pages-core.md 的第 2.1 节）。
 * `lit`：选中节点的端口点亮成 accent，运行中节点的端口点亮成 running（docs/design/iris/M4-spec/pages-core.md 的第 2.1 节「选中/运行中 accent 或 running」）。
 * 可按的范围比看到的圆点大（透明的 `::before`），拖线不必对准 6px 的圆点。已连接的端口不扩大：
 * 它既拖不出、也接不了新的连线（链不分叉、不汇合），扩大的范围只会盖住端口旁边那一段能点选、右键的连线。
 */
export function BaseHandle({
	className,
	state = "idle",
	variant = "chain",
	lit,
	...props
}: ComponentProps<typeof Handle> & {
	state?: "connected" | "open" | "idle";
	variant?: "chain" | "dispatch";
	lit?: "selected" | "running" | undefined;
}) {
	return (
		<Handle
			data-state={state}
			data-lit={lit}
			className={cn(
				"min-h-0! min-w-0! border-[1.5px] border-input bg-surface-inset",
				// 命中范围比圆点大：透明的伪元素向四周各伸出 8px，外观不变。
				"before:absolute before:-inset-2 before:rounded-full data-[state=connected]:before:hidden",
				variant === "chain" ? "rounded-full" : "rounded-sm border-running",
				"data-[state=connected]:border-input data-[state=connected]:bg-input",
				variant === "dispatch" && "data-[state=connected]:border-running",
				"data-[state=open]:border-dashed",
				"data-[lit=selected]:border-primary! data-[lit=selected]:bg-primary!",
				"data-[lit=running]:border-running! data-[lit=running]:bg-running!",
				className,
			)}
			{...props}
		/>
	);
}
