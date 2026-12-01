// 画布的键盘操作（#844 从 FlowCanvas.tsx 拆出，在原来的位置调用，副作用的先后不变）。
import type { Position } from "@sfly/orchestration";
import { type RefObject, useEffect, useRef } from "react";
import { dialogOpen, isEditable, onCanvasFocus } from "#/lib/focus";
import type { SfEdge, SfNode } from "./flow";
import { isNavigationKey, navigateChain } from "./navigation";
import {
	type CanvasSelection,
	extendNodes,
	latestNode,
	NO_SELECTION,
	selectNode,
	soleNode,
} from "./selection";

/** 键盘处理读的画布状态：每次渲染交进来，按键时读最新的一份。 */
export interface CanvasKeys {
	nodes: SfNode[];
	edges: SfEdge[];
	selection: CanvasSelection;
	editable: boolean;
	onSelect(selection: CanvasSelection): void;
	onEnter?(): void;
	/** 节点不在可见区域时把镜头移过去，返回镜头有没有移动。 */
	reveal(id: string): boolean;
	openNodeMenu(id: string, at?: Position): void;
	stopFollowing(cause: "manual" | "keyboard"): void;
}

/**
 * 键盘：方向键沿链切换（按住 Shift 是加选）、Enter、Esc、Shift+F10 / 菜单键。
 * 焦点在画布本身（空白处、节点卡片）或页面上没有焦点时才处理；监听挂在 document 上，`wrapper` 是画布容器。
 */
export function useCanvasKeyboard(
	wrapper: RefObject<HTMLDivElement | null>,
	keys: CanvasKeys,
): void {
	const latest = useRef(keys);
	latest.current = keys;
	useEffect(() => {
		const focusNode = (id: string) =>
			requestAnimationFrame(() => {
				const card = wrapper.current?.querySelector<HTMLElement>(
					`[data-node-id="${CSS.escape(id)}"]`,
				);
				card?.focus({ preventScroll: true });
			});
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
			const target = event.target instanceof Element ? event.target : null;
			const root = wrapper.current;
			if (!root || isEditable(target) || dialogOpen()) return;
			// 焦点在画布本身（空白处、节点卡片）或页面上没有焦点时才处理，工具条按钮等保持原样（lib/focus 的 onCanvasFocus）。
			if (!onCanvasFocus(target) || !(target === document.body || root.contains(target))) return;
			const {
				nodes,
				edges,
				selection,
				editable,
				onSelect,
				onEnter,
				reveal,
				openNodeMenu,
				stopFollowing,
			} = latest.current;
			const cardId = target?.closest<HTMLElement>("[data-node-id]")?.dataset.nodeId;
			if (cardId && (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) {
				// 拦下默认行为：浏览器自己的右键菜单不再弹出。
				event.preventDefault();
				openNodeMenu(cardId);
			} else if (isNavigationKey(event.key)) {
				event.preventDefault();
				const next = navigateChain(
					{
						nodes: nodes.map((n) => ({ id: n.id, kind: n.data.node.kind })),
						edges: edges.map((e) => ({
							from: e.source,
							to: e.target,
							kind: e.data?.kind ?? "chain",
						})),
					},
					// 多选时从最近选中的节点出发，收成单选。
					soleNode(latestNode(selection)),
					event.key,
				);
				if (next) {
					// 按住 Shift（可编辑画布）：走到的节点加进选中的一组，键盘也能多选，再 Tab 到浮动工具条新建注释框（#818）。
					onSelect(event.shiftKey && editable ? extendNodes(selection, next) : selectNode(next));
					// 选中的节点在视野外：镜头平移过去，跟随执行不再拉回，所以暂停。
					if (reveal(next)) stopFollowing("keyboard");
					focusNode(next);
				}
			} else if (event.key === "Enter" && selection.kind !== "none") {
				event.preventDefault();
				onEnter?.();
			} else if (event.key === "Escape" && selection.kind !== "none") {
				event.preventDefault();
				onSelect(NO_SELECTION);
				root.focus({ preventScroll: true });
			}
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [wrapper]);
}
