import { describe, expect, it } from "vitest";
import { atBottom, followAfterScroll, movedAway } from "./log-follow";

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
