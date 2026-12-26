import { useId, useLayoutEffect, useRef, useState } from "react";
import { cn } from "#/lib/cn";

type Edge = "top" | "bottom" | "left";

const EDGE_CLASS: Record<Edge, string> = {
	top: "right-0 left-0 -top-1 h-2 cursor-row-resize",
	bottom: "right-0 left-0 -bottom-1 h-2 cursor-row-resize",
	// 面板自己裁剪溢出（圆角），拖动条贴在边缘内侧。
	left: "top-0 bottom-0 left-0 w-2 cursor-col-resize",
};

/**
 * 区块边缘的拖动条：按住拖动调整大小，双击恢复默认。
 * edge：拖动条在区块的哪条边——下沿（往下拖变高）、上沿（往上拖变高）调高度，左沿（往左拖变宽）调宽度。
 * 也可以用键盘：聚焦后按方向键（调高度用上下，调宽度用左右）每次调整 16px，Enter 恢复默认。
 */
export function ResizeHandle({
	label,
	edge,
	size,
	measure,
	min,
	max,
	onResize,
	onReset,
}: {
	label: string;
	edge: Edge;
	/** 当前设置的大小（高度或宽度）；null 表示默认。 */
	size: number | null;
	/** 开始拖动时区块的实际大小。 */
	measure: () => number;
	min: number;
	max: () => number;
	onResize: (size: number) => void;
	onReset: () => void;
}) {
	const drag = useRef<{ at: number; size: number } | null>(null);
	const [active, setActive] = useState(false);
	const hintId = useId();
	const [reading, setReading] = useState({ now: min, max: min });
	const refresh = () =>
		setReading((prev) => {
			const next = { now: Math.round(measure()), max: Math.round(max()) };
			return prev.now === next.now && prev.max === next.max ? prev : next;
		});
	// 大小取决于布局，React 不跟踪：每次渲染后量一次；被调的区块（拖动条的父元素）尺寸一变就再量一次。
	// 只靠渲染后量不够：面板自动收起把 height 从 90 改成 37 时，减少动效下 degrade.css 给所有元素压了
	// transition-duration: 0.01ms（transition-property 是初始值 all），布局副作用里那一刻读到的还是旧高度 90；
	// 过渡结束后的尺寸变化由 ResizeObserver 报上来，读数才跟上。窗口缩放后聚焦时再量一次（onFocus）。
	const handle = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		refresh();
		const parent = handle.current?.parentElement;
		if (!parent) return;
		const observer = new ResizeObserver(refresh);
		observer.observe(parent);
		return () => observer.disconnect();
	});
	const clamp = (s: number) => Math.round(Math.max(min, Math.min(max(), s)));
	const horizontal = edge === "left";
	const sign = edge === "bottom" ? 1 : -1;
	const [shrinkKey, growKey] = horizontal ? ["ArrowRight", "ArrowLeft"] : ["ArrowUp", "ArrowDown"];
	const pointer = (e: React.PointerEvent) => (horizontal ? e.clientX : e.clientY);
	return (
		// biome-ignore lint/a11y/useSemanticElements: 可拖动的分隔条没有对应的原生元素（hr 不能聚焦）
		<div
			ref={handle}
			role="separator"
			aria-orientation={horizontal ? "vertical" : "horizontal"}
			aria-label={label}
			aria-valuemin={min}
			aria-valuemax={Math.max(min, reading.max)}
			aria-valuenow={Math.min(Math.max(min, reading.now), Math.max(min, reading.max))}
			aria-describedby={hintId}
			tabIndex={0}
			title={`${label}（双击恢复默认）`}
			data-active={active || undefined}
			className={cn("group absolute z-10 outline-offset-[-2px]", EDGE_CLASS[edge])}
			onPointerDown={(e) => {
				if (e.button !== 0) return;
				e.preventDefault();
				e.currentTarget.setPointerCapture(e.pointerId);
				drag.current = { at: pointer(e), size: measure() };
				setActive(true);
			}}
			onPointerMove={(e) => {
				const start = drag.current;
				if (start) onResize(clamp(start.size + sign * (pointer(e) - start.at)));
			}}
			onPointerUp={() => {
				drag.current = null;
				setActive(false);
			}}
			onPointerCancel={() => {
				drag.current = null;
				setActive(false);
			}}
			onDoubleClick={onReset}
			onFocus={refresh}
			onKeyDown={(e) => {
				if (e.key === shrinkKey || e.key === growKey) {
					e.preventDefault();
					// 调高度时「下」总是把拖动条往下移：在下沿变高，在上沿变矮。
					const grow = horizontal ? e.key === growKey : (e.key === growKey) === (sign === 1);
					onResize(clamp((size ?? measure()) + (grow ? 16 : -16)));
				} else if (e.key === "Enter") {
					e.preventDefault();
					onReset();
				}
			}}
		>
			<span id={hintId} className="sr-only">
				{`${horizontal ? "左右" : "上下"}方向键每次调整 16 像素，双击或按 Enter 恢复默认`}
			</span>
			<span
				aria-hidden
				className={cn(
					"absolute rounded-sm bg-border-strong opacity-55 transition-opacity group-hover:opacity-100 group-data-active:opacity-100",
					horizontal
						? "top-1/2 left-0 h-8 w-1 -translate-y-1/2"
						: "top-0 left-1/2 h-1 w-8 -translate-x-1/2",
				)}
			/>
		</div>
	);
}
