import { NODE_SIZE } from "@sfly/orchestration";
import type { Rect } from "@xyflow/react";

/**
 * 画布的几何常量——唯一来源（#35）。节点卡片的尺寸、端口位置、连线端点、子流程区域的留白、
 * 缩放范围都从这里取；卡片和端口的尺寸以内联样式写入 DOM，
 * 连线端点由节点位置加这里的端口偏移算出（不依赖测量到的端口位置）。
 * 卡片尺寸与子流程区域留白来自整理布局算法（@sfly/orchestration 的 layout.ts，控制面也用它排初始布局）。
 */

/**
 * 节点卡片。运行状态下卡片按内容长高（「正在做」一行与主指标都在时，#356）：
 * 子流程区域、注释框、适配视图和跟随执行按量出来的高度算（flow.ts 的 `layoutOf`）。端口按这里的高度放，不随它移动。
 */
export const NODE_WIDTH = NODE_SIZE.width;
export const NODE_HEIGHT = NODE_SIZE.height;
/** 卡片圆角：同心 5 档的 r-lg 16（docs/DESIGN-SYSTEM.md §3.3 链 5：节点卡 16 − 内边距 12 = kind chip 4）。 */
export const NODE_RADIUS = 16;

/** 端口直径 6px（圆点；调度端口是旋转 45° 的方块，外接框同宽；docs/design/iris/M4-spec/pages-core.md 的第 2.1 节 连线）。 */
export const PORT_SIZE = 6;

/** 端口中心相对节点左上角的位置。 */
export const PORTS = {
	/** 链入口：左侧中点（子流程入口节点在同一位置接收调度连线）；卡片长高时仍在原来的高度。 */
	in: { x: 0, y: NODE_HEIGHT / 2 },
	/** 链出口：右侧中点，同上。 */
	out: { x: NODE_WIDTH, y: NODE_HEIGHT / 2 },
	/** 调度出口：异步任务节点底边中点。 */
	dispatch: { x: NODE_WIDTH / 2, y: NODE_HEIGHT },
} as const;

/**
 * 缩放范围。下限 0.3：卡片高 72（232×72），再小时语义缩放后的标题（屏幕上 12px、行高 1.45）在卡片里放不下；
 * 打开时自动适配视图最多放大到 1。
 */
export const MIN_ZOOM = 0.3;
export const MAX_ZOOM = 2;
export const FIT_MAX_ZOOM = 1;

/**
 * 语义缩放阈值：缩放比例低于它时卡片只留站点灯、标题和底边的进度线（右侧的数字、第二行收起，
 * 一行只够放标题）。高于它时文字也会随缩小而在世界坐标里放大（zoom-text.ts），屏幕上不小于 11px（数字与拉丁字母）、
 * 12px（中文）；阈值取在两行放大后的文字还放得进 72 高的卡片的位置（标题 1.45 倍行高加第二行 1.35 倍行高，
 * 0.65 时约 54）。一行 5 个节点的主链开着检查器适配视图时约在 0.68–0.72，打开时就能看到完整的卡片。
 */
export const LOD_THRESHOLD = 0.65;
// 「看得清的大小」也是它：整理布局之后视图至少放大到这里（viewport.ts）。卡片完整显示（刚好不进语义缩放），
// 相邻卡片之间还有约 29px，一屏放得下一行主链和它下面的子流程。整张图在这个大小放不下时从左上角开始显示。
/**
 * 再小时（data-lod-far）卡片只留站点灯和标题：进度线也收起，执行中、失败、等待中的灯放大到屏幕上 18px，
 * 已完成、待执行的灯缩成一个小点——看全图时只有要盯的状态显眼（docs/DESIGN-SYSTEM.md §2.3）。
 */
export const LOD_FAR_THRESHOLD = 0.4;

/** 悬浮控件与视口边缘的间距。 */
export const FLOAT_GAP = 12;
/** 底部工具条（高 42 + 下边距 14 + 间距）占住的高度：适配视图、定位时避开。 */
export const DOCK_SPACE = 72;

/** 小地图展开尺寸（#1400）：160×104，展开的玻璃面板。 */
export const MINIMAP_SIZE = { width: 160, height: 104 } as const;
/** 小地图展开时头部「概览」一行的高度（h-8 = 32）。 */
/** 展开的小地图里缩略图的位置与尺寸（144×64，左上角 8,32；四周留 8 / 底边 8）。 */
export const MINIMAP_THUMB = { x: 8, y: 32, width: 144, height: 64 } as const;
/** 小地图收起尺寸（#1400 切片 5）：44×40 的玻璃按钮，只留图标。 */
export const MINIMAP_COLLAPSED_SIZE = { width: 44, height: 40 } as const;

/** 底部工具条在编辑模式下的宽度（量出来的），e2e（panel-resize.spec.ts）检查它不会超过这个值。
 * 算法：外框边框 2 + 内边距 2×4 + 12 个 size-8 按钮 384 + 缩放读数 min-w-12 48 + 4 条分隔（mx-1 + w-px = 9）36 + 16 个 gap-1 间隔 64 = 542。 */
export const DOCK_WIDTH = 542;
/** 工具条占的高度（含 1px 上下边框，向上取 4px 倍数）。 */
const DOCK_HEIGHT = 44;
/** 工具条离视口底边的距离（bottom-3，与左下角小地图的 FLOAT_GAP 12 同一条底边）。 */
const DOCK_BOTTOM = 12;
/** 工具条右端与检查器左边缘的最小间距。 */
export const DOCK_INSPECTOR_GAP = 8;
/** 工具条左端与收起的小地图之间的间距。 */
export const DOCK_MINIMAP_GAP = 4;
/** 工具条左侧必须让出的宽度：收起的小地图（边距 12 + 44）加间距。 */
export const DOCK_LEFT_CLEAR = FLOAT_GAP + MINIMAP_COLLAPSED_SIZE.width + DOCK_MINIMAP_GAP;

/** 检查器尺寸（docs/DESIGN-SYSTEM.md §3.4 / 1920×1080 基准）：宽 400（--inspector-w），高度跟随凹槽（凹槽高减上下边距 12+12，见各检查器）。 */
export const INSPECTOR_SIZE = { width: 400 } as const;

export const INSPECTOR_MARGIN = 12;

/** 检查器最宽时要给画布留出的宽度：除了检查器，画布至少要放下小地图、工具条和间距，否则工具条会压住小地图。 */
export const INSPECTOR_CANVAS_RESERVE =
	FLOAT_GAP + MINIMAP_SIZE.width + FLOAT_GAP + DOCK_WIDTH + FLOAT_GAP + INSPECTOR_MARGIN;

/** 展开的小地图放不下同一行时，抬到工具条上方（距底边 DOCK_BOTTOM + DOCK_HEIGHT + 间距）。 */
export const MINIMAP_LIFTED_BOTTOM = DOCK_BOTTOM + DOCK_HEIGHT + DOCK_INSPECTOR_GAP;

/**
 * 展开的小地图与工具条、检查器在同一行放不下时，把展开的小地图抬到工具条上方（1280×800 展开侧栏）。
 * 同一行需要：边距 + 展开小地图 + 间距 + 工具条 + 间距 + 检查器（含边距）。
 * 凹槽宽度还没量到（undefined）时按不抬处理。
 */
export function minimapLifted(wellWidth: number | undefined, inspectorSpace: number): boolean {
	if (wellWidth === undefined) return false;
	const row =
		FLOAT_GAP +
		MINIMAP_SIZE.width +
		DOCK_MINIMAP_GAP +
		DOCK_WIDTH +
		DOCK_INSPECTOR_GAP +
		inspectorSpace;
	return wellWidth < row;
}

/** 视口四周被悬浮控件占住的区域（px）：适配视图、键盘定位节点时避开。 */
export interface CanvasInsets {
	top: number;
	right: number;
	bottom: number;
	left: number;
}

/** 一组矩形的外接矩形。 */
export function unionOf(rects: readonly Rect[]): Rect {
	const x = Math.min(...rects.map((r) => r.x));
	const y = Math.min(...rects.map((r) => r.y));
	return {
		x,
		y,
		width: Math.max(...rects.map((r) => r.x + r.width)) - x,
		height: Math.max(...rects.map((r) => r.y + r.height)) - y,
	};
}
