// 跟随执行：镜头框住执行中的节点，只动镜头（#844 从 FlowCanvas.tsx 拆出，在原来的位置调用，副作用的先后不变）。
import type { LayoutDocument } from "@sfly/orchestration";
import type { Viewport } from "@xyflow/react";
import { useReactFlow } from "@xyflow/react";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { ACTION } from "#/lib/copy";
import { shortcutText } from "#/lib/shortcuts";
import type { SfEdge, SfNode } from "./flow";
import { createFrameScheduler, followViewport, framedInView, sameViewport } from "./follow";
import type { CanvasInsets } from "./geometry";
import { VIEWPORT_MS, viewportDuration } from "./motion";

/**
 * 跟随执行（运行状态）：镜头框住 `running`（执行中的节点，含子流程区域，规则见 follow.ts）。打开时马上框，
 * 之后执行前沿（`running`）变化后停留 follow.ts 的 `FOLLOW_DWELL_MS` 才平移；只移动镜头，不改选中的节点。
 * 拖动画布、缩放（滚轮或工具条的按钮），或用方向键把选中移到视野外的节点（镜头平移过去）时关闭，并在读屏的实时区域播报。
 */
export interface FollowExecution {
	/** 跟随着；运行结束后是 false。 */
	active: boolean;
	/** 不能打开（运行结束）：按钮禁用，F 不生效。 */
	disabled: boolean;
	/** 执行中的节点（画布上的 ID）。 */
	running: readonly string[];
	/** 按钮和 F 切换：这是用户的选择，要记住。 */
	onChange(active: boolean): void;
	/**
	 * 画布自己在拖动、缩放和键盘选到视野外时停止跟随：只在当前页面有效，不是用户的选择，刷新后回到按钮或 F 上次选的状态。
	 * 之后按钮或 F 恢复。
	 */
	onPause(): void;
}

/**
 * 跟随执行的镜头：`follow` 打开时框住执行中的节点，执行前沿变化后停留一会儿再平移，卡片长高出了可见区域时马上重新框。
 * `area` 是视口四周被悬浮控件占住的宽度，`layout` 是画布上的布局，`wrapper` 是画布容器。
 * 返回读屏播报的文字、关闭跟随（用户自己动了镜头）、和窗口大小变了时重新框（没在跟随时什么都不做，返回 false）。
 */
export function useFollowCamera({
	follow,
	area,
	layout,
	wrapper,
}: {
	follow: FollowExecution | undefined;
	area: CanvasInsets;
	layout: LayoutDocument;
	wrapper: RefObject<HTMLDivElement | null>;
}) {
	const flow = useReactFlow<SfNode, SfEdge>();
	const layoutRef = useRef(layout);
	layoutRef.current = layout;
	// —— 跟随执行：镜头框住执行中的节点，只动镜头 ——
	const followRef = useRef(follow);
	followRef.current = follow;
	const areaRef = useRef(area);
	areaRef.current = area;
	/** 上一次框住的执行中节点：卡片长高后看它们还在不在可见区域里。 */
	const framedRef = useRef<readonly string[] | null>(null);
	/**
	 * 跟随自己发起的这一次平移：目标视口，以及被中断后是不是已经补框过一次。
	 * 平移途中点到画布或节点，d3-zoom 的 mousedown 会直接中断过渡（#382），这次平移就停在半路；
	 * 中断会让平移的结束事件照常到来，拿它和这个目标比就知道有没有走到。
	 */
	const pendingRef = useRef<{ viewport: Viewport; retried: boolean } | null>(null);
	const frameRunning = useCallback(
		(duration: number, running = followRef.current?.running, retried = false) => {
			if (!running) return;
			const el = wrapper.current;
			if (!el) return;
			const viewport = followViewport({
				running,
				layout: layoutRef.current,
				size: { width: el.clientWidth, height: el.clientHeight },
				area: areaRef.current,
			});
			framedRef.current = running;
			pendingRef.current = viewport ? { viewport, retried } : null;
			// 收尾（`finishFraming`）看的是 pendingRef：时长为 0 时结束事件是同步来的，所以先记目标再发起平移。
			if (viewport) void flow.setViewport(viewport, { duration });
		},
		[flow, wrapper],
	);
	/**
	 * 跟随自己那次平移的结束：落点就是目标，收尾；跟随已经不跟了（用户拖动、缩放或关掉了），收尾。
	 * 半路被打断（#382）只在用户那一按一抬的抬起时补框：按下那一刻 d3-zoom 中断过渡的事件不带 sourceEvent，
	 * 这时还看不出用户是要点一下还是要拖动。
	 * 用户拖动这条路上，待办必须在判断落点之前清掉：拖动的第一下 onMove 就调 `stopFollowing`，那里同步清 pending，
	 * 拖动结束的 onMoveEnd 到这里时 pending 已经是 null；这里再按「跟随还开着吗」清一遍。两处都清，才不会被当成
	 * 「没落到目标」在用户拖完之后再框回去、抢走用户拖到的位置。清掉之后才轮到「要不要补框」这个判断。
	 * 一次打断只补一次，补框再被打断也不再追。
	 */
	const finishFraming = useCallback(
		(event: MouseEvent | TouchEvent | null, viewport: Viewport) => {
			const pending = pendingRef.current;
			if (!pending) return;
			const current = followRef.current;
			if (!current?.active || pending.retried || sameViewport(viewport, pending.viewport)) {
				pendingRef.current = null;
				return;
			}
			if (!event) return;
			pendingRef.current = null;
			frameRunning(viewportDuration(VIEWPORT_MS), current.running, true);
		},
		[frameRunning],
	);
	/**
	 * 别的程序平移（适配视图、整理布局、键盘定位）要接管镜头：先注销跟随自己待收尾的那一次，
	 * 否则它结束时会被当成「跟随被打断」抢回镜头。
	 */
	const forgetFraming = useCallback(() => {
		pendingRef.current = null;
	}, []);
	const [announcement, setAnnouncement] = useState("");
	/** 用户自己动镜头（拖动、缩放）或键盘选到视野外的节点：关闭跟随并告诉读屏用户怎么恢复。 */
	const stopFollowing = useCallback((cause: "manual" | "keyboard") => {
		// 跟随关了，跟随自己那次平移就不再需要收尾（平移还在跑的话照常跑完，落点不动）。
		// 必须同步清：拖动结束的 onMoveEnd 是下一轮才来的，等它到了再清，就会先把镜头拽回执行中的节点。
		pendingRef.current = null;
		const current = followRef.current;
		if (!current?.active) return;
		current.onPause();
		const stopped = `已停止${ACTION.followExecution}，按 ${shortcutText("canvas-follow")} 恢复`;
		setAnnouncement(cause === "manual" ? stopped : `镜头已移到选中的节点，${stopped}`);
	}, []);
	// 什么时候框见 createFrameScheduler；画布卸载时取消等待中的那一次。
	const followKey = flow.viewportInitialized && follow?.active ? follow.running.join("\n") : null;
	const [frames] = useState(createFrameScheduler);
	useEffect(
		() => frames.update(followKey, () => frameRunning(viewportDuration(VIEWPORT_MS))),
		[frames, followKey, frameRunning],
	);
	useEffect(() => frames.cancel, [frames]);
	const following = follow?.active ?? false;
	// 框好以后卡片才长高（多了「正在做」一行）、长出来的部分落到可见区域外时，马上重新框上一次框的那些节点；
	// 执行前沿的变化照旧等停留时间（上面的 frames）。
	useEffect(() => {
		const framed = framedRef.current;
		const el = wrapper.current;
		if (!following || !framed || !el) return;
		const frame = {
			running: framed,
			layout,
			size: { width: el.clientWidth, height: el.clientHeight },
			area: areaRef.current,
		};
		if (!framedInView({ ...frame, viewport: flow.getViewport() })) {
			frameRunning(viewportDuration(VIEWPORT_MS), framed);
		}
	}, [following, layout, flow, frameRunning, wrapper]);
	useEffect(() => {
		if (!following) pendingRef.current = null;
		if (following) setAnnouncement("");
	}, [following]);
	const reframe = useCallback(
		(duration: number): boolean => {
			if (!followRef.current?.active) return false;
			frameRunning(duration);
			return true;
		},
		[frameRunning],
	);
	return { announcement, stopFollowing, reframe, finishFraming, forgetFraming };
}
