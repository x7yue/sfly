import { useStore } from "@xyflow/react";
import { useLayoutEffect } from "react";
import { LOD_FAR_THRESHOLD, LOD_THRESHOLD } from "./geometry";

/**
 * 画布内文字的字号（语义缩放）：画布容器上有 `--canvas-zoom`（当前缩放比例）和 `data-lod`
 * （低于 LOD_THRESHOLD 时为 true）。字号取 max(原字号, 屏幕最小字号 ÷ 缩放比例)，
 * 缩小视图时文字在世界坐标里放大，屏幕上始终不小于最小字号（12px）。
 * 单位是 rem，跟着浏览器的字号设置走。
 *
 * Tailwind 只能识别源码里完整写出的类名，所以这里逐个写死。
 */
/** 含中文的文字（卡片头部、状态、连线标签、区域标题、卡片第二行）：12px。 */
export const ZOOM_TEXT_12 = "text-[length:max(0.75rem,calc(0.75rem/var(--canvas-zoom)))]";
/** 卡片标题：14px，语义缩放时在屏幕上不小于 13px（看全图也读得出节点名）。 */
export const ZOOM_TEXT_TITLE = "text-[length:max(0.875rem,calc(0.8125rem/var(--canvas-zoom)))]";
/** 语义缩放时隐藏的细节（卡片第二行、标签、连线标签）。 */
export const LOD_HIDDEN = "in-data-[lod=true]:hidden";
/**
 * 注释框的标题（框外左上方的胶囊）：屏幕上 15px，缩小视图时不小于 14px，比卡片标题大一号，看全图时先读到阶段名。
 * 标题按底边放在框上方，字变大时往上长。
 */
export const ZOOM_TEXT_BAND = "text-[length:max(0.9375rem,calc(0.875rem/var(--canvas-zoom)))]";
/**
 * 节点种类图标的方块：方块与图标按所在文字的字号（em）取尺寸。卡片头部随语义缩放一起放大，缩小视图时
 * 仍能分辨种类，也不会撑高头部；添加节点菜单里放在 11px 文字中（约 18px）。
 */
export const KIND_CHIP =
	"grid size-[1.6em] flex-none place-items-center rounded-md bg-muted text-ink-subtle [&_svg]:size-[1.05em]";

/** 把当前缩放比例写到画布容器上（--canvas-zoom、data-lod、data-lod-far），供语义缩放的 CSS 使用。 */
export function ZoomVariables({ target }: { target: React.RefObject<HTMLDivElement | null> }) {
	const zoom = useStore((s) => s.transform[2]);
	// 在绘制前写进去：语义字号（max(…, …/var(--canvas-zoom))）和视口变换必须同一帧生效，
	// 否则动画的每一帧里标题带都按上一帧的缩放量尺寸，抬起的高度对不上。
	useLayoutEffect(() => {
		const el = target.current;
		if (!el) return;
		el.style.setProperty("--canvas-zoom", String(zoom));
		el.dataset.lod = String(zoom < LOD_THRESHOLD);
		el.dataset.lodFar = String(zoom < LOD_FAR_THRESHOLD);
	}, [zoom, target]);
	return null;
}
