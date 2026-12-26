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

/** 日志抽屉停读时底部留的高度（px）：比停读胶囊（高 34）高，胶囊不遮最后一行（#1400）。 */
export const CAPSULE_CLEARANCE = 44;
/** 跟随时底部留的高度（px）。 */
const FOLLOW_PADDING = 8;

/** 日志抽屉的跟随状态：跟随末尾，或停读（上滚离开末尾，胶囊浮出）。 */
type FollowPhase = "following" | "paused";

/** 停读胶囊：有新的行时数出来（「↑ 新增 24 行 · 回到最新」），没有时是「↓ 回到最新」。 */
interface FollowCapsule {
	unseen: number;
	text: string;
}

export interface FollowView {
	phase: FollowPhase;
	/** 停读时浮出的胶囊；跟随中或下面还有没加载的行（hasNewer）时为 null。 */
	capsule: FollowCapsule | null;
}

/** 日志抽屉三态（跟随 / 停读 / 回到最新）里当前显示什么（#1400）。 */
export function followView({
	following,
	unseen,
	hasNewer = false,
}: {
	following: boolean;
	unseen: number;
	hasNewer?: boolean;
}): FollowView {
	if (following) return { phase: "following", capsule: null };
	if (hasNewer) return { phase: "paused", capsule: null };
	const n = Math.max(0, unseen);
	return {
		phase: "paused",
		capsule: { unseen: n, text: n > 0 ? `↑ 新增 ${n} 行 · 回到最新` : "↓ 回到最新" },
	};
}

/** 停读期间来了新行：计数只增不减（行数变少时保持原值，不减成负数）。 */
export function countUnseen(previous: number, current: number): number {
	return Math.max(previous, current, 0);
}

/** 点胶囊回到最新：恢复跟随、计数清零。 */
export function resumeFollow(): { follow: true; unseen: 0 } {
	return { follow: true, unseen: 0 };
}

/** 日志列表底部留白：停读时留出胶囊的位置，最后一行不被遮住。 */
export function logPaddingEnd(following: boolean): number {
	return following ? FOLLOW_PADDING : CAPSULE_CLEARANCE;
}

/** 日志抽屉头右侧的状态：「跟随末尾」或「已停读 · 新增 N 行」（02-A 的「已停读 · 新增 24 行」）。 */
export interface DrawerHead {
	following: boolean;
	unseen: number;
	text: string;
}

/** 抽屉头的状态文字；跟随时计数归零，停读时数出停读期间新增的行。 */
export function logDrawerHead({
	following,
	unseen,
}: {
	following: boolean;
	unseen: number;
}): DrawerHead {
	if (following) return { following: true, unseen: 0, text: "跟随末尾" };
	const n = Math.max(0, unseen);
	return { following: false, unseen: n, text: n > 0 ? `已停读 · 新增 ${n} 行` : "已停读" };
}
