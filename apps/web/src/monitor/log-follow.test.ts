import { describe, expect, it } from "vitest";
import {
	atBottom,
	CAPSULE_CLEARANCE,
	countUnseen,
	followAfterScroll,
	followView,
	logDrawerHead,
	logPaddingEnd,
	movedAway,
	resumeFollow,
} from "./log-follow";

/**
 * 一台假的日志列表滚动容器（#1301）：只模拟浏览器会做的事——
 * 贴底是 `scrollTop = scrollHeight`，被夹到「内容高 - 视口高」；视口变小或变大时位置不动，
 * 但浏览器会派发一次滚动事件（改面板高度时实测如此），位置超出新的最大滚动位置时夹回来。
 */
function container(contentHeight: number, viewportHeight: number) {
	let clientHeight = viewportHeight;
	let scrollTop = 0;
	/** 上次贴底后的 scrollTop（LogList 的 pinnedTop）。 */
	let pinnedTop: number | null = null;
	/** 跟不跟随末尾（LogList 的 follow）。 */
	let following = true;
	const metrics = () => ({ scrollTop, clientHeight, scrollHeight: contentHeight });
	const maxTop = () => Math.max(0, contentHeight - clientHeight);

	/** 日志行变化后的贴底、虚拟列表的 onChange（LogList 的 pin）。 */
	const pin = () => {
		if (!following) return;
		if (movedAway(metrics(), pinnedTop) && !atBottom(metrics())) {
			following = false;
			return;
		}
		scrollTop = maxTop();
		pinnedTop = scrollTop;
	};
	/** 浏览器派发一次滚动事件（onScroll）。 */
	const scroll = () => {
		const next = followAfterScroll(metrics(), { pinnedTop, following, hasNewer: false });
		following = next.follow;
		if (next.pin) pin();
	};
	/** 面板变高变矮（展开、收起、拖动）：位置不动，浏览器派发一次滚动事件。 */
	const resize = (height: number) => {
		clientHeight = height;
		scrollTop = Math.min(scrollTop, maxTop());
		scroll();
	};
	/** 读者自己滚动（滚轮、拖动滚动条）。 */
	const userScroll = (top: number) => {
		scrollTop = Math.max(0, Math.min(maxTop(), top));
		scroll();
	};
	return {
		pin,
		resize,
		userScroll,
		scroll,
		following: () => following,
		/** 离底部还有多少像素：0（或不到 8）就是贴底了。 */
		fromBottom: () => contentHeight - scrollTop - clientHeight,
	};
}

describe("日志列表跟随末尾", () => {
	// #1301 的实录：40 行日志、内容 812px。面板从 264 掉到 52（展开途中还没到最终高度）时，
	// 浏览器派发了一次滚动事件、scrollTop 一点没动（还是 548）：跟随被关掉，之后虚拟列表每次
	// onChange 都直接返回，面板落到 199 时列表停在 548，离底部 65px。
	it("面板展开途中变矮的那次滚动不结束跟随，最后贴住底部", () => {
		const log = container(812, 264);
		log.pin(); // 第一次贴底：812 - 264
		expect(log.fromBottom()).toBe(0);

		log.resize(52); // 面板掉到 52：位置没动，浏览器派发滚动事件
		log.pin(); // 虚拟列表的 onChange
		log.resize(199); // 面板落到最终高度：位置仍在范围内，浏览器不派发滚动事件
		log.pin(); // 之后每次 onChange

		expect(log.fromBottom()).toBe(0);
		expect(log.following()).toBe(true);
	});

	it("读者自己滚上去就不再跟随，也不把他拉回底部", () => {
		const log = container(812, 199);
		log.pin();
		log.userScroll(300);
		expect(log.following()).toBe(false);
		log.pin();
		expect(log.fromBottom()).toBe(313);
	});

	it("读者滚回底部又跟着走", () => {
		const log = container(812, 199);
		log.pin();
		log.userScroll(300);
		log.userScroll(613);
		expect(log.following()).toBe(true);
	});
});

describe("跟随的判定", () => {
	it("在底部就是跟随，已经贴着底不用再贴", () => {
		expect(
			followAfterScroll(
				{ scrollTop: 613, clientHeight: 199, scrollHeight: 812 },
				{ pinnedTop: 613, following: true, hasNewer: false },
			),
		).toEqual({ follow: true, pin: false });
	});

	it("读者自己滚上去就不跟随，也不贴回去", () => {
		expect(
			followAfterScroll(
				{ scrollTop: 548, clientHeight: 199, scrollHeight: 812 },
				{ pinnedTop: 613, following: true, hasNewer: false },
			),
		).toEqual({ follow: false, pin: false });
	});

	it("位置没动、视口变矮了还在跟随：贴回去，不结束跟随", () => {
		expect(
			followAfterScroll(
				{ scrollTop: 548, clientHeight: 199, scrollHeight: 812 },
				{ pinnedTop: 548, following: true, hasNewer: false },
			),
		).toEqual({ follow: true, pin: true });
	});

	it("读者本来就停在别处：视口变化不把他拉回底部", () => {
		expect(
			followAfterScroll(
				{ scrollTop: 548, clientHeight: 199, scrollHeight: 812 },
				{ pinnedTop: 548, following: false, hasNewer: false },
			),
		).toEqual({ follow: false, pin: false });
	});

	it("下面还有没加载的行（hasNewer）时不跟随，滚到哪都不贴底", () => {
		expect(
			followAfterScroll(
				{ scrollTop: 613, clientHeight: 199, scrollHeight: 812 },
				{ pinnedTop: null, following: true, hasNewer: true },
			),
		).toEqual({ follow: false, pin: false });
	});

	it("和上次贴底的位置差不到 1px 不算读者滚动了", () => {
		const box = { clientHeight: 199, scrollHeight: 812 };
		expect(movedAway({ ...box, scrollTop: 548.4 }, 548)).toBe(false);
		expect(movedAway({ ...box, scrollTop: 546 }, 548)).toBe(true);
		expect(movedAway({ ...box, scrollTop: 548 }, null)).toBe(false);
	});
});

// #1400 日志抽屉三态：跟随 / 停读 / 回到最新。
describe("日志抽屉停读胶囊（三态）", () => {
	it("跟随：没有胶囊", () => {
		expect(followView({ following: true, unseen: 0, hasNewer: false })).toEqual({
			phase: "following",
			capsule: null,
		});
		expect(followView({ following: true, unseen: 12, hasNewer: false }).capsule).toBeNull();
	});

	it("停读且没有新行：浮出「↓ 回到最新」", () => {
		expect(followView({ following: false, unseen: 0, hasNewer: false })).toEqual({
			phase: "paused",
			capsule: { unseen: 0, text: "↓ 回到最新" },
		});
	});

	it("停读期间来了新行：数出来写进胶囊", () => {
		expect(followView({ following: false, unseen: 24, hasNewer: false })).toEqual({
			phase: "paused",
			capsule: { unseen: 24, text: "↑ 新增 24 行 · 回到最新" },
		});
		expect(countUnseen(0, 5)).toBe(5);
		expect(countUnseen(5, 7)).toBe(7);
		expect(countUnseen(7, 7)).toBe(7);
		// 行数变少（重新加载、过滤）不把计数减成负数
		expect(countUnseen(7, 2)).toBe(7);
	});

	it("下面还有没加载的行（hasNewer）时不显示回到最新胶囊", () => {
		expect(followView({ following: false, unseen: 3, hasNewer: true }).capsule).toBeNull();
	});

	it("点胶囊回到最新：恢复跟随、计数清零、胶囊消失", () => {
		const resumed = resumeFollow();
		expect(resumed).toEqual({ follow: true, unseen: 0 });
		expect(
			followView({ following: resumed.follow, unseen: resumed.unseen, hasNewer: false }).capsule,
		).toBeNull();
	});

	it("停读时底部留 44，胶囊不遮最后一行；跟随时只留原来的 8", () => {
		expect(CAPSULE_CLEARANCE).toBe(44);
		expect(logPaddingEnd(true)).toBe(8);
		expect(logPaddingEnd(false)).toBe(44);
		// 胶囊高 34（7:800 的 162×34）：底部留白比胶囊高，最后一行在胶囊上面
		expect(logPaddingEnd(false)).toBeGreaterThan(34);
	});
});

// #1403 切片 2：抽屉头右侧的状态文字（02-A「已停读 · 新增 24 行」，跟随时「跟随末尾」）。
describe("日志抽屉头状态", () => {
	it("跟随时写「跟随末尾」，计数清零", () => {
		expect(logDrawerHead({ following: true, unseen: 24 })).toEqual({
			following: true,
			unseen: 0,
			text: "跟随末尾",
		});
	});

	it("停读且有新行：写「已停读 · 新增 N 行」", () => {
		expect(logDrawerHead({ following: false, unseen: 24 })).toEqual({
			following: false,
			unseen: 24,
			text: "已停读 · 新增 24 行",
		});
	});

	it("停读但还没有新行：只写「已停读」", () => {
		expect(logDrawerHead({ following: false, unseen: 0 }).text).toBe("已停读");
		// 负数不当成新行
		expect(logDrawerHead({ following: false, unseen: -3 })).toEqual({
			following: false,
			unseen: 0,
			text: "已停读",
		});
	});
});
