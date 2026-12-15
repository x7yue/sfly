import type { ScrollBox } from "#/lib/scroll-more";

/** 离底部不到这么多像素就算在底部（px）：贴底和「跟不跟随」用同一个值。 */
const AT_BOTTOM = 8;

/** 距离上次贴底超过这么多像素才算读者自己滚了（px）：亚像素和取整的差不算。 */
const MOVED = 1;

/** 在底部：下面没有还没看到的内容。 */
export const atBottom = ({ scrollTop, clientHeight, scrollHeight }: ScrollBox) =>
	scrollHeight - scrollTop - clientHeight < AT_BOTTOM;

/** 读者自己把视口移开了：和上次贴底的位置差超过 1px。还没贴过底时（刚挂载）不算。 */
export const movedAway = ({ scrollTop }: ScrollBox, pinnedTop: number | null) =>
	pinnedTop !== null && Math.abs(scrollTop - pinnedTop) > MOVED;

/** 列表跟随末尾的状态：{@link followAfterScroll} 的输入。 */
export interface FollowState {
	/** 上次贴底后的 scrollTop；还没贴过底时为 null。 */
	pinnedTop: number | null;
	/** 这次滚动之前跟不跟随末尾。 */
	following: boolean;
	/** 最后一行之后还有没加载的行：这时一直不跟随。 */
	hasNewer: boolean;
}

/** 一次滚动事件之后还跟不跟随末尾、要不要立刻贴回去。 */
export interface FollowDecision {
	follow: boolean;
	/** 贴回底部：跟随中、位置没动、又不在底部，是视口变小把末尾挡在了下面。 */
	pin: boolean;
}

/**
 * 一次滚动事件之后还跟不跟随末尾、要不要贴回去（#1301）。滚动事件不只有读者滚出来的：面板展开、
 * 收起、窗口缩放改了视口高度时浏览器也会派发一次，位置一点没动。所以判两件事：
 * - 位置被移开了（和上次贴底差过 1px）才是读者自己滚上去的，不再跟随；
 * - 位置没动、又不在底部，是视口变小把末尾挡在了下面：还在跟随就贴回去，不结束跟随。
 * 读者本来就停在别处（不跟随）时，视口变化也不把他拉回底部。
 * 最后一行之后还有没加载的行（hasNewer）时一直不跟随，滚到底只去加载更新的一页。
 */
export function followAfterScroll(box: ScrollBox, state: FollowState): FollowDecision {
	if (state.hasNewer) return { follow: false, pin: false };
	if (atBottom(box)) return { follow: true, pin: false };
	if (!state.following || movedAway(box, state.pinnedTop)) return { follow: false, pin: false };
	return { follow: true, pin: true };
}
