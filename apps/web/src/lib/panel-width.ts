import { useSyncExternalStore } from "react";

/**
 * 右侧面板（编排画布的检查器、运行抽屉）的宽度：拖动左边缘调整，保存在 localStorage，
 * 所有场景、两种面板共用一个值，刷新后保持。没有保存过时用各自的默认宽度（检查器 400、抽屉 460）。
 * 上限同时看视口和面板旁边的内容：不超过视口宽度的 50%（docs/DESIGN-SYSTEM.md §3.4：1920 下 0.6 会到 1152，画布只剩 492，工具条放不下），
 * 也要给左边的内容留出 `reserve`（px，默认不留）。
 * 检查器要给画布的工具条和小地图留位置，运行抽屉不用。
 */
const STORAGE_KEY = "sfly.panel.width";
/** 上限：视口宽度的 50%（docs/DESIGN-SYSTEM.md §3.4）。 */
const MAX_VIEWPORT_RATIO = 0.5;
const listeners = new Set<() => void>();

/** 检查器拖动的下限（360）；默认宽度 400 见 components/canvas/geometry.ts 的 INSPECTOR_SIZE。 */
export const INSPECTOR_MIN_WIDTH = 360;

export const maxPanelWidth = (viewportWidth: number, reserve = 0) =>
	Math.floor(Math.min(viewportWidth * MAX_VIEWPORT_RATIO, viewportWidth - reserve));

/** 面板实际显示的宽度：保存的宽度（没有就用 defaultWidth，默认是下限）收进 [下限, 上限]；上限小于下限时用下限。 */
export function clampPanelWidth(
	saved: number | null,
	viewportWidth: number,
	min: number,
	reserve = 0,
	defaultWidth: number = min,
): number {
	return Math.round(
		Math.max(min, Math.min(maxPanelWidth(viewportWidth, reserve), saved ?? defaultWidth)),
	);
}

function read(): number | null {
	const saved = Number(window.localStorage.getItem(STORAGE_KEY));
	return Number.isFinite(saved) && saved > 0 ? saved : null;
}

/** 保存宽度；null 表示恢复默认。 */
export function setPanelWidth(width: number | null) {
	if (width === null) window.localStorage.removeItem(STORAGE_KEY);
	else window.localStorage.setItem(STORAGE_KEY, String(Math.round(width)));
	for (const l of listeners) l();
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	window.addEventListener("resize", listener);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("resize", listener);
	};
}

/**
 * 面板当前的宽度（px）；窗口或容器缩小时按上限收回。min 是这个面板的默认宽度与下限，reserve 见文件开头。
 * `availableWidth` 是面板所在的那块区域的宽度（画布凹槽）；不给时按窗口宽度算。
 */
export function usePanelWidth(
	min: number = INSPECTOR_MIN_WIDTH,
	reserve = 0,
	availableWidth?: number,
	defaultWidth: number = min,
): number {
	return useSyncExternalStore(
		subscribe,
		() => clampPanelWidth(read(), availableWidth ?? window.innerWidth, min, reserve, defaultWidth),
		() => Math.max(min, defaultWidth),
	);
}
