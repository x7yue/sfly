import { describe, expect, it } from "vitest";
import {
	PANEL_FLOOR,
	panelCap,
	TIMELINE_BODY_MAX_PX,
	TIMELINE_BODY_MIN,
	timelineBodyMax,
} from "./detail-layout";

const TOPBAR = 52;
const BANNER = 43;
const CHARTS = 300;
/** 视口高度 → 失败的运行里详情的可用高度（窗口减顶栏、横幅）。 */
const available = (viewport: number) => viewport - TOPBAR - BANNER;

describe("底部面板的上限：详情高度的 28%，限制在 190–320px", () => {
	it("1280×800 是 209px，1440×900 是 237px；很矮时不低于 190px，很高时不超过 320px", () => {
		expect(panelCap(800 - TOPBAR)).toBe(209);
		expect(panelCap(900 - TOPBAR)).toBe(237);
		expect(panelCap(600 - TOPBAR)).toBe(PANEL_FLOOR);
		expect(panelCap(1600 - TOPBAR)).toBe(320);
	});
});

describe("时间线主体的上限：图表和底部面板要的高度留出来，剩下多少给多少", () => {
	it("面板内容多：面板只算到 190px，时间线和改之前一样（1280×800 是 800 − 52 − 43 − 46 − 300 − 190 = 169；标题行 46 = sm 32 + 上下 6 + 2 条 1px 底边）", () => {
		expect(timelineBodyMax(available(800), CHARTS, panelCap(800 - TOPBAR))).toBe(169);
		expect(timelineBodyMax(available(800), CHARTS, 320)).toBe(169);
	});

	it("面板内容少：让出来的高度给时间线（日志 5 行的面板约 150px，时间线多得 57px）", () => {
		expect(timelineBodyMax(available(800), CHARTS, 150)).toBe(209);
	});

	it("图表没有指标、只留工具栏时，时间线放得下更多行，但不超过 420px", () => {
		expect(timelineBodyMax(available(800), 48, 150)).toBe(TIMELINE_BODY_MAX_PX);
		expect(timelineBodyMax(available(800), 120, 150)).toBe(389);
	});

	it("窗口很矮：不低于 120px，行多了在里面滚动", () => {
		expect(timelineBodyMax(available(600), CHARTS, PANEL_FLOOR)).toBe(TIMELINE_BODY_MIN);
	});
});
