/**
 * 运行监控详情的竖直分配（docs/DESIGN-SYSTEM.md 6.7）里的几个数。从上到下是时间线、图表工作区、底部面板：
 * 底部面板按内容定高度，有上限（{@link panelCap}）；图表工作区要留的高度定了（`chartsReservedHeight`）；剩下的才是
 * 时间线的（{@link timelineBodyMax}），时间线行不多时按内容的高度，再剩下的给图表工作区。
 */

/**
 * 时间线标题行（缩放、实时跟随、收起）占的高度（px）：sm 按钮 32（4px 栅格，h-8）+ 上下各 8（py-2，4px 间距刻度）+ 标题行 1px 底边 +
 * 时间线区块 1px 底边 = 50（Wave 2A 前上下内边距 6px 时是 46；#1399 时 sm 按钮 30，是 44；再之前 26，是 40）。
 */
const TIMELINE_HEADER_HEIGHT = 50;

/** 时间线主体最高的高度（px）：默认的版面和拖动调高都不超过它。 */
export const TIMELINE_BODY_MAX_PX = 420;

/** 窗口再矮，时间线主体也不低于这个高度（px，行多了在里面滚动）。 */
export const TIMELINE_BODY_MIN = 120;

/**
 * 底部面板上限的下限（px）：1440×900 和 1280×800 下面板内容多时不低于它（更矮的窗口里它一直让到标签行）。
 * 取 202px：1280×800 下「动作」页签的表头和第一行要在面板里露出来（实测 168px 时第一行在面板之外；
 * Wave 3C 4px 栅格清零后动作工具栏 py-2、计数行 py-1、表头 py-2、分组行 pt-3 合计高了 12px，190→202）。
 */
export const PANEL_FLOOR = 202;
/** 底部面板上限的上限（px）。 */
const PANEL_CEILING = 320;
/** 底部面板的上限占详情高度的比例。 */
const PANEL_SHARE = 0.28;

/**
 * 底部面板最高的默认高度（px）：详情的高度（窗口减顶栏）的 28%，限制在 202–320px。面板按内容定高度，内容比它高时
 * 停在这里、在里面滚动；拖动调整后用拖动的高度。
 */
export const panelCap = (detailHeight: number): number =>
	Math.min(PANEL_CEILING, Math.max(PANEL_FLOOR, Math.round(detailHeight * PANEL_SHARE)));

/**
 * 时间线主体最高的高度（px）：`available` 是详情的可用高度（失败横幅以下，时间线、图表、面板共用的高度），
 * `chartsReserved` 是图表工作区要留的高度，`panel` 是底部面板按内容要的高度。面板只算到 {@link PANEL_FLOOR}：
 * 面板内容少时让出来的给时间线；内容多时时间线先拿，面板在剩下的里面（最少 202px）滚动，不比改之前挤时间线。
 * 最少 {@link TIMELINE_BODY_MIN}、最多 {@link TIMELINE_BODY_MAX_PX}。
 */
export const timelineBodyMax = (available: number, chartsReserved: number, panel: number): number =>
	Math.min(
		TIMELINE_BODY_MAX_PX,
		Math.max(
			TIMELINE_BODY_MIN,
			available - TIMELINE_HEADER_HEIGHT - chartsReserved - Math.min(panel, PANEL_FLOOR),
		),
	);
