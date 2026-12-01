import { type RefObject, useEffect, useLayoutEffect, useState } from "react";

// 底部面板按内容定高度（#809，docs/DESIGN-SYSTEM.md 6.7）：量面板的内容排开要多高。

/**
 * 一个元素里的内容排到哪里（视口里的 y）：没有子元素、自己直接有文字、或者代码直接给了高度（`style.height`，例如日志列表
 * 只画看得见的行、用一个定高的元素撑出全部行的高度）的，是它自己的下沿；否则是子元素里排得最靠下的，加上它自己的下内边距和
 * 下边框。不看其余有子元素的元素自己有多高：撑满父元素的包装（`h-full`）跟着面板的高度变，看它的高度就成了面板现在多高、
 * 内容就要多高。
 */
function contentBottom(el: HTMLElement): number {
	const children = [...el.children].filter((child) => child instanceof HTMLElement);
	const text = [...el.childNodes].some(
		(node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim(),
	);
	if (children.length === 0 || text || el.style.height !== "") {
		return (
			el.getBoundingClientRect().bottom +
			(Number.parseFloat(getComputedStyle(el).marginBottom) || 0)
		);
	}
	const style = getComputedStyle(el);
	return (
		Math.max(...children.map(contentBottom)) +
		(Number.parseFloat(style.paddingBottom) || 0) +
		(Number.parseFloat(style.borderBottomWidth) || 0)
	);
}

/**
 * 面板内容排开要多高（px）：面板现在的高度，减去它的主滚动区（页签内容里最外层的 `overflow-auto` 里最高的那个，没有时是页签内容本身）
 * 现在的可视高度，加上那个区里内容的高度（{@link contentBottom}）。和面板现在多高无关，所以按它定高度不会来回跳，
 * 换页签时也不会停在上一个页签的高度。量不到（收起了）时为 null。
 *
 * **只看最外层的**：「尝试」页签的卡片里错误详情自己也是一个滚动区（`max-h-80 overflow-auto`）。面板矮的时候主滚动区（卡片的网格）
 * 的可视高度是 0，卡片里那个反倒更高，按它量出来的高度比标签行还矮，面板就一直停在标签行（#809 合并 #810 之后 CI 上碰到过）。
 */
function contentHeight(panel: HTMLElement): number | null {
	const content = panel.querySelector<HTMLElement>('[role="tabpanel"]');
	if (!content) return null;
	const scrollers = [...content.querySelectorAll<HTMLElement>(".overflow-auto")].filter((el) => {
		// 外面还套着页签内容里的另一个滚动区的，不是主滚动区。
		const outer = el.parentElement?.closest<HTMLElement>(".overflow-auto");
		return !outer || !content.contains(outer);
	});
	const area =
		scrollers.length === 0
			? content
			: scrollers.reduce((best, el) => (el.clientHeight > best.clientHeight ? el : best));
	const top = area.getBoundingClientRect().top - area.scrollTop;
	const bottom = Math.max(
		0,
		...[...area.children]
			.filter((child) => child instanceof HTMLElement)
			.map((child) => contentBottom(child) - top),
	);
	const inner = Math.max(
		bottom + (Number.parseFloat(getComputedStyle(area).paddingBottom) || 0),
		area.scrollHeight > area.clientHeight ? area.scrollHeight : 0,
	);
	return Math.ceil(panel.offsetHeight - area.clientHeight + inner);
}

/** 面板内容排开要多高（{@link contentHeight}）：面板里的内容变了、面板的尺寸变了都重新量。 */
function useContentHeight(panel: RefObject<HTMLElement | null>): number | null {
	const [height, setHeight] = useState<number | null>(null);
	useLayoutEffect(() => {
		const el = panel.current;
		if (!el) return;
		let frame = 0;
		const measure = () => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => setHeight(contentHeight(el)));
		};
		// 第一次在绘制之前量：面板不先按上限画一帧再缩回内容的高度。
		setHeight(contentHeight(el));
		const resize = new ResizeObserver(measure);
		resize.observe(el);
		const mutation = new MutationObserver(measure);
		mutation.observe(el, {
			subtree: true,
			childList: true,
			attributes: true,
			attributeFilter: ["style", "class"],
		});
		return () => {
			cancelAnimationFrame(frame);
			resize.disconnect();
			mutation.disconnect();
		};
	}, [panel]);
	return height;
}

/**
 * 面板要的高度（px），报告给详情（`onWanted`，剩下的高度给时间线）：收起时是标签行的高度、用户拖动过是拖到的高度（`given`），
 * 没有（null）时按内容定高度（还没量出来时先用 `cap`）；都不超过 `cap`。
 */
export function usePanelWanted(
	panel: RefObject<HTMLElement | null>,
	given: number | null,
	cap: number,
	onWanted: (height: number) => void,
): number {
	const natural = useContentHeight(panel);
	const wanted = Math.min(cap, given ?? natural ?? cap);
	useEffect(() => onWanted(wanted), [wanted, onWanted]);
	return wanted;
}
