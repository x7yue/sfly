import {
	ANNOTATION_TITLE_SPACE,
	annotationBoxes,
	NODE_SIZE,
	nonMembersInside,
	type Position,
	subflowRegions,
} from "@sfly/orchestration";
import { type Annotation, annotationColor } from "@sfly/schema";
import {
	Background,
	BackgroundVariant,
	type EdgeChange,
	getViewportForBounds,
	type IsValidConnection,
	MiniMap,
	type NodeChange,
	type OnConnect,
	type OnConnectEnd,
	type OnEdgesChange,
	type OnNodesChange,
	ReactFlow,
	useReactFlow,
	useStoreApi,
	ViewportPortal,
} from "@xyflow/react";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { useShortcut } from "#/components/shortcuts";
import { UntrustedParts } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { Button } from "@/components/ui/button";
import { ContextMenu } from "@/components/ui/context-menu";
import { ChevronDownIcon, MapIcon } from "@/components/ui/icon";
import { AnnotationBoxes } from "./AnnotationBoxes";
import {
	annotationDrop,
	boxContains,
	cardCenter,
	detachedAnnotations,
	dropHint,
	hasDropEffect,
} from "./annotation-drop";
import { CanvasDock, type CanvasTool, DOCK_CLEARANCE } from "./CanvasDock";
import { type CanvasMenuTarget, FitViewMenuItem, MENU_LABEL, menuAnchor } from "./CanvasMenu";
import { SelectionToolbar } from "./CanvasToolbar";
import {
	type AnnotationEdit,
	type CanvasContextValue,
	type CanvasInfo,
	FlowCanvasContext,
	type NodeDecoration,
	type NodeGround,
	type PortState,
} from "./context";
import { edgeTypes } from "./FlowEdge";
import { type DocEdge, docEdgeOf, edgeId, layoutOf, type SfEdge, type SfNode } from "./flow";
import { rectInView } from "./follow";
import {
	type CanvasInsets,
	DOCK_INSPECTOR_GAP,
	DOCK_LEFT_CLEAR,
	DOCK_SPACE,
	FIT_MAX_ZOOM,
	FLOAT_GAP,
	MAX_ZOOM,
	MIN_ZOOM,
	MINIMAP_COLLAPSED_SIZE,
	MINIMAP_LIFTED_BOTTOM,
	MINIMAP_SIZE,
	MINIMAP_THUMB,
	minimapLifted,
	NODE_HEIGHT,
	NODE_WIDTH,
	unionOf,
} from "./geometry";
import { MinimapAnnotations } from "./MinimapAnnotations";
import { MINIMAP_ACCENT, MINIMAP_VIEWPORT_FILL, minimapLook, useMinimap } from "./minimap-state";
import { VIEWPORT_MS, viewportDuration } from "./motion";
import { nodeTypes } from "./NodeCard";
import { SubflowRegions } from "./SubflowRegions";
import {
	type CanvasSelection,
	isNodeSelected,
	multipleNodes,
	NO_SELECTION,
	selectAnnotation,
	selectedAnnotation,
	selectNode,
	selectNodes,
	toggleNode,
	withSelectChanges,
} from "./selection";
import { useCanvasKeyboard } from "./use-canvas-keyboard";
import { type FollowExecution, useFollowCamera } from "./use-follow-camera";
import { readableViewport } from "./viewport";
import { ZoomVariables } from "./zoom-text";

/**
 * 可配置的编排画布（#35；以 xyflow 官方 React Flow UI 组件为起点）：铺满容器，控件悬浮在上面。
 *
 * 画布本身负责：节点卡片、连线、子流程区域、注释框、语义缩放（--canvas-zoom / data-lod，见 zoom-text.ts）、
 * 打开时与窗口变化时自动适配视图（避开 `insets` 指出的悬浮控件）、底部工具条、左下小地图、
 * 键盘浏览（方向键沿链切换、↓/↑ 进出子流程、Enter 交给 onEnter、Esc 取消选中；不用方向键移动节点）、
 * 可编辑时的多选（指针工具下 Shift 拖动框选、Ctrl/⌘ 点击加选减选、点子流程区域标题选中整个子流程）、
 * 点注释框的标题带选中注释框，拖动标题带整组移动成员；选中或悬停注释框（标题带上，只读也一样）时
 * 成员高亮、框里的非成员节点变淡（NodeCard 按节点外层的 `annotation-member` / `annotation-dim` 类名画）。
 *
 * 使用方负责：节点与连线的状态（受控）、选中状态（受控，见 selection.ts）、右侧检查器和其他悬浮控件（children）。
 *
 * 扩展点（后续票据复用这一个组件，不再各写一套画布）：
 * - `editable={false}`：只读（不能拖动、连线、删除、多选），用于运行状态（#41）与版本对比（#40）；
 * - `decorateNode` / `decorateEdge` / `enteringEdges` / `regionMeta`：叠加运行状态、主指标槽、差异标记（见 context.ts）；
 * - `follow`：运行状态的「跟随执行」，镜头框住执行中的节点（见 FollowExecution）；
 * - `menu`：右键菜单的内容（CanvasMenu.tsx）；不给时空白处的菜单只有「适配视图」，节点没有菜单；
 *   连线菜单只在可编辑时打开（只读时右键连线等同于右键空白处）；
 * - `annotationEdit`：注释框和多选的操作（只在 `editable` 时生效）：选中注释框或几个节点时浮出工具条
 *   （注释框的颜色、用多选新建注释框；删除注释框只在检查器里，#818），拖动节点进出注释框（annotation-drop.ts：松手处高亮、卡片下面写着结果）；
 *
 * 连线不能拖动端点改接：要换一条连线就先断开，再从端口拖线连上（#817）。显示名称、注释框的标题只在检查器里改。
 * - `onDeleteNodes`：删除选中的节点（Delete 键）交给使用方，由它决定连线怎么处理（删除并接上前后）；
 * - `dockStart` / `dockTools`：工具条上的「＋ 添加节点」与撤销 / 重做 / 整理布局（#39）；
 * - `onNodesChange` / `onEdgesChange` / `onConnect`：编辑操作，撤销栈（#39）可以包在外面。
 *
 * 必须放在 ReactFlowProvider 里（使用方也要用 useReactFlow 时把 provider 放在更外层）。
 */
export interface FlowCanvasProps {
	/** 画布区域的无障碍名称。 */
	label: string;
	nodes: SfNode[];
	edges: SfEdge[];
	/** 场景文档里的注释框（范围由成员算出）。 */
	annotations?: readonly Annotation[];
	info: CanvasInfo;
	/** 选中了什么（只含画布上有的节点）。 */
	selection: CanvasSelection;
	onSelect(selection: CanvasSelection): void;
	/** 可以拖动节点、连线、删除、多选（默认 false：只读）。 */
	editable?: boolean;
	onNodesChange?: OnNodesChange<SfNode>;
	onEdgesChange?: OnEdgesChange<SfEdge>;
	onConnect?: OnConnect;
	onConnectEnd?: OnConnectEnd;
	isValidConnection?: IsValidConnection<SfEdge>;
	/** 视口四周被悬浮控件占住的区域（不含工具条与小地图，画布自己会加上）。 */
	insets: CanvasInsets;
	decorateNode?: (id: string, node: SfNode["data"]["node"]) => NodeDecoration | undefined;
	decorateEdge?: CanvasContextValue["decorateEdge"];
	enteringEdges?: CanvasContextValue["enteringEdges"];
	regionMeta?: CanvasContextValue["regionMeta"];
	follow?: FollowExecution;
	/** 选中了东西时按 Enter（焦点在画布上）：通常把焦点移到检查器。 */
	onEnter?(): void;
	/** 检查器开关（工具条按钮与 I 键）；检查器本身由使用方渲染。 */
	inspector?: { open: boolean; onToggle(): void };
	/** 大纲开关（工具条按钮与 O 键）；大纲本身由使用方渲染。 */
	outline?: { open: boolean; onToggle(): void };
	/** 整理布局的次数：每次变化（整理之后）画布把视图摆到看得清的大小（viewport.ts 的 readableViewport）。 */
	tidied?: number;
	/** 小地图的开关是否记在本机（默认记住；版本对比的窄画布不记）。打开时没记过就收起（minimap-state.ts）。 */
	rememberMinimap?: boolean;
	/** 画布凹槽的宽度（px）：展开的小地图与工具条、检查器同一行放不下时抬到工具条上方（geometry.ts 的 minimapLifted）。 */
	wellWidth?: number;
	/**
	 * 画布容器变大变小时重新适配视图，直到用户在画布上点击、滚轮或按键（默认只在打开时和窗口变化时适配）。
	 * 版本对比用：两个版本的数据先后到达，上方的差异摘要出现后画布变矮，先打开的那个要跟着重新居中。
	 */
	refitOnResize?: boolean;
	/**
	 * 右键菜单的内容（`ContextMenuItem` 等，见 ui/context-menu），按右键的对象给出；
	 * 不给时空白处的菜单只有「适配视图」（只读画布），节点上不弹菜单。
	 * 节点菜单用鼠标右键或焦点在节点上按 Shift+F10 / 菜单键打开。
	 */
	menu?: (target: CanvasMenuTarget) => ReactNode;
	/**
	 * 用 Delete / Backspace 删除选中的节点（多选时是整组，入口节点也在内）：给了就由使用方删除（画布自己不删），
	 * 不给时画布直接删掉节点和它的连线。只在 `editable` 时生效。
	 */
	onDeleteNodes?(ids: readonly string[]): void;
	/** 注释框和多选的操作（见上面的扩展点说明）；不给时没有工具条，拖动节点也不改注释框。 */
	annotationEdit?: AnnotationEdit;
	dockStart?: ReactNode;
	dockTools?: ReactNode;
	/** 悬浮在画布上、Tab 顺序排在画布与工具条之后的控件（检查器）；要先于画布获得焦点的（顶栏）放在 FlowCanvas 前面。 */
	children?: ReactNode;
}

export type { FollowExecution } from "./use-follow-camera";

const NO_ANNOTATIONS: readonly Annotation[] = [];

/** 正在拖动的一组节点：抓着的是哪个，是否按住 Alt（从原来的注释框里拖出）。 */
interface NodeDrag {
	ids: readonly string[];
	grabbed: string;
	detach: boolean;
}

/** 多选工具条的底边离选中的卡片顶边多远（画布坐标）。 */
const SELECTION_TOOLBAR_GAP = 14;
/** 拖动提示离卡片底边多远（画布坐标）。 */
const DROP_HINT_GAP = 10;

export function FlowCanvas({
	label,
	nodes,
	edges,
	annotations = NO_ANNOTATIONS,
	info,
	selection,
	onSelect,
	editable = false,
	onNodesChange,
	onEdgesChange,
	onConnect,
	onConnectEnd,
	isValidConnection,
	insets,
	decorateNode,
	decorateEdge,
	enteringEdges,
	regionMeta,
	follow,
	onEnter,
	inspector,
	outline,
	tidied = 0,
	rememberMinimap = true,
	wellWidth,
	refitOnResize = false,
	menu,
	onDeleteNodes,
	annotationEdit,
	dockStart,
	dockTools,
	children,
}: FlowCanvasProps) {
	const flow = useReactFlow<SfNode, SfEdge>();
	const store = useStoreApi<SfNode, SfEdge>();
	const wrapper = useRef<HTMLDivElement>(null);
	const hintId = useId();
	const [tool, setTool] = useState<CanvasTool>("pointer");
	const [minimap, toggleMinimap] = useMinimap(rememberMinimap);
	// 小地图的 DOM 挂在画布区域最后（Tab 顺序排在画布与检查器之后），内容用 portal 放进去，仍能拿到 React Flow 的上下文。
	const [minimapSlot, setMinimapSlot] = useState<HTMLDivElement | null>(null);
	const minimapUp = minimap && minimapLifted(wellWidth, insets.right);

	const ports = useMemo(() => {
		const map = new Map<string, PortState>();
		const get = (id: string) => {
			let p = map.get(id);
			if (!p) {
				p = { in: false, out: false, dispatch: false };
				map.set(id, p);
			}
			return p;
		};
		for (const e of edges) {
			if (e.data?.kind === "dispatch") get(e.source).dispatch = true;
			else get(e.source).out = true;
			get(e.target).in = true;
		}
		return map;
	}, [edges]);

	// 画布上的节点和连线（只留结构和位置）：子流程区域和注释框的范围由它算出，选中、悬停不会让它重算。
	const layout = useMemo(() => layoutOf(nodes, edges), [nodes, edges]);
	// 正在拖动的节点（只在能改注释框时记）：按住 Alt 拖动时框不跟着它们走（annotation-drop.ts）。
	const [drag, setDrag] = useState<NodeDrag | null>(null);
	const shownAnnotations = useMemo(
		() => (drag?.detach ? detachedAnnotations(annotations, drag.ids) : annotations),
		[annotations, drag],
	);
	const boxes = useMemo(
		() => annotationBoxes({ ...layout, annotations: shownAnnotations }),
		[layout, shownAnnotations],
	);
	// 每张卡片所在的底色：所在注释框的颜色（成员和框里的非成员），子流程区域里的是区域的淡底（区域画在注释框上面）。
	const grounds = useMemo(() => {
		const map = new Map<string, NodeGround>();
		for (const box of boxes) {
			const color = annotationColor(box.annotation);
			for (const id of [...box.members, ...nonMembersInside(layout, box)])
				map.set(id, { color, subflow: false });
		}
		// 子流程区域画在注释框的底板上面：区域里的节点叠上区域的淡紫，注释框的颜色照旧。
		for (const region of subflowRegions(layout)) {
			for (const id of region.members)
				map.set(id, { color: map.get(id)?.color ?? "canvas", subflow: true });
		}
		return map;
	}, [boxes, layout]);
	// 强调哪个注释框：鼠标停在标题带上的，没有就是选中的。
	const [hoveredAnnotation, setHoveredAnnotation] = useState<string | null>(null);
	const emphasized = hoveredAnnotation ?? selectedAnnotation(selection);
	const emphasis = useMemo(() => {
		const found = boxes.find((b) => b.annotation.id === emphasized);
		if (!found) return undefined;
		return {
			members: new Set(found.members),
			dimmed: new Set(nonMembersInside(layout, found)),
		};
	}, [boxes, emphasized, layout]);

	// 选中由使用方控制。React Flow 自己的 select 变化只在框选时采用（框到哪些节点由它算），
	// 点击的选中由 onNodeClick 决定，其他时候（拖动没选中的节点、点连线）的 select 变化不往外传。
	const shownNodes = useMemo(
		() =>
			nodes.map((n) => {
				const selected = isNodeSelected(selection, n.id);
				const className = emphasis?.members.has(n.id)
					? "annotation-member"
					: emphasis?.dimmed.has(n.id)
						? "annotation-dim"
						: undefined;
				return n.selected === selected && n.className === className
					? n
					: { ...n, selected, className };
			}),
		[nodes, selection, emphasis],
	);
	/** 正在框选：按下鼠标起到松开为止（React Flow 在这期间才有 userSelectionRect）。 */
	const boxSelecting = useCallback(() => store.getState().userSelectionRect !== null, [store]);
	const handleNodesChange = useCallback(
		(changes: NodeChange<SfNode>[]) => {
			const picked = changes.flatMap((c) => (c.type === "select" ? [c] : []));
			if (picked.length > 0 && boxSelecting()) onSelect(withSelectChanges(selection, picked));
			const rest = changes.filter((c) => c.type !== "select");
			if (rest.length > 0) onNodesChange?.(rest);
		},
		[onNodesChange, onSelect, selection, boxSelecting],
	);
	// 框选时 React Flow 把连到框里节点的连线也选中：不要，选中的连线只来自点击（之后按 Delete 断开它）。
	const handleEdgesChange = useCallback(
		(changes: EdgeChange<SfEdge>[]) => {
			const rest = boxSelecting()
				? changes.filter((c) => !(c.type === "select" && c.selected))
				: changes;
			if (rest.length > 0) onEdgesChange?.(rest);
		},
		[onEdgesChange, boxSelecting],
	);

	// —— 视图：适配时避开悬浮控件 ——
	const area = useMemo(
		() => ({
			top: insets.top + FLOAT_GAP,
			right: insets.right + FLOAT_GAP,
			bottom: insets.bottom + DOCK_SPACE,
			left: insets.left + FLOAT_GAP,
		}),
		[insets],
	);
	const fitOptions = useMemo(
		() => ({
			padding: {
				top: `${area.top + 24}px`,
				right: `${area.right + 24}px`,
				bottom: `${area.bottom + 16}px`,
				left: `${area.left + 24}px`,
			} as const,
			maxZoom: FIT_MAX_ZOOM,
			minZoom: MIN_ZOOM,
		}),
		[area],
	);
	// 适配视图把节点和注释框的范围一起放进视口：框的范围由成员算出，比节点的外接框大（子流程成员的框更大），
	// 只按节点算的话，节点贴着适配的边距时，框的外沿会伸到视口或检查器、工具条下面去。
	// 范围按布局里的位置算，不等 React Flow 量出节点尺寸：卡片按布局里量出来的高度（运行状态下会长高），
	// 打开画布时还没量，按原高度。
	const extent = useRef({ layout, boxes });
	extent.current = { layout, boxes };
	const contentBounds = useCallback(() => {
		const { layout: current, boxes: framed } = extent.current;
		const rects = [
			...current.nodes.flatMap(({ position: p, height }) =>
				p ? [{ x: p.x, y: p.y, width: NODE_WIDTH, height: height ?? NODE_HEIGHT }] : [],
			),
			// 注释框的标题写在框外上方，一起算进去。
			...framed.map(({ box: b }) => ({
				x: b.x,
				y: b.y - ANNOTATION_TITLE_SPACE,
				width: b.w,
				height: b.h + ANNOTATION_TITLE_SPACE,
			})),
		];
		return rects.length > 0 ? unionOf(rects) : null;
	}, []);
	// 适配视图、整理布局这些程序平移接管镜头时，先注销跟随自己待收尾的那一次框选（见 use-follow-camera 的 forgetFraming）。
	const forgetFramingRef = useRef<() => void>(() => {});
	const fitTo = useCallback(
		(duration: number) => {
			const bounds = contentBounds();
			if (!bounds) return;
			const { width, height } = store.getState();
			const { minZoom, maxZoom, padding } = fitOptions;
			forgetFramingRef.current();
			void flow.setViewport(
				getViewportForBounds(bounds, width, height, minZoom, maxZoom, padding),
				{ duration },
			);
		},
		[flow, store, fitOptions, contentBounds],
	);
	// 整理布局之后：视图摆到看得清的大小（viewport.ts），不保持原来的视图，也不缩成看不清的全图。
	// 节点的新位置和这个计数在同一次渲染里到达，extent 已经是整理后的布局。
	const showReadable = useRef<() => void>(() => {});
	showReadable.current = () => {
		const bounds = contentBounds();
		if (!bounds) return;
		const { width, height } = store.getState();
		forgetFramingRef.current();
		void flow.setViewport(readableViewport(bounds, { width, height }, area), {
			duration: viewportDuration(VIEWPORT_MS),
		});
	};
	useEffect(() => {
		if (tidied) showReadable.current();
	}, [tidied]);
	const fit = useCallback(() => fitTo(viewportDuration(VIEWPORT_MS)), [fitTo]);
	const fitToRef = useRef(fitTo);
	fitToRef.current = fitTo;
	// 打开画布：视口（缩放平移）建好之后适配一次（没有动画）；这时节点还没量完尺寸，React Flow 把它们藏着，不会闪一下。
	const fitted = useRef(false);
	useLayoutEffect(() => {
		if (!flow.viewportInitialized || fitted.current) return;
		fitted.current = true;
		fitToRef.current(0);
	}, [flow.viewportInitialized]);

	const { announcement, stopFollowing, reframe, finishFraming, forgetFraming } = useFollowCamera({
		follow,
		area,
		layout,
		wrapper,
	});
	forgetFramingRef.current = forgetFraming;

	const canEdit = editable && tool === "pointer";
	const selectSubflow = useCallback(
		(ids: readonly string[]) => onSelect(selectNodes(ids)),
		[onSelect],
	);
	const pickAnnotation = useCallback((id: string) => onSelect(selectAnnotation(id)), [onSelect]);

	// —— 拖动节点进出注释框：拖动中算出松手会怎样（高亮要加入的框、卡片下面写着结果），松手时交给使用方 ——
	const dropEdit = canEdit ? annotationEdit : undefined;
	const grabbedAt = drag && layout.nodes.find((n) => n.id === drag.grabbed)?.position;
	const drop = useMemo(
		() =>
			drag && grabbedAt
				? annotationDrop({
						annotations,
						layout,
						dragged: drag.ids,
						center: cardCenter(grabbedAt),
						detach: drag.detach,
					})
				: null,
		[drag, grabbedAt, annotations, layout],
	);
	const hint = drop && dropHint(drop);
	const trackDrag = (event: MouseEvent | TouchEvent, node: SfNode, dragged: SfNode[]) => {
		const next: NodeDrag = {
			ids: dragged.map((n) => n.id),
			grabbed: node.id,
			detach: event.altKey,
		};
		setDrag((d) =>
			d &&
			d.grabbed === next.grabbed &&
			d.detach === next.detach &&
			d.ids.join() === next.ids.join()
				? d
				: next,
		);
	};
	const endDrag = (event: MouseEvent | TouchEvent, node: SfNode, dragged: SfNode[]) => {
		setDrag(null);
		if (!dropEdit) return;
		// 松手时的位置以 React Flow 给出的为准（画布上的节点可能还没更新到最后一次移动）。
		const moved = new Map(dragged.map((n) => [n.id, n.position]));
		const final = {
			...layout,
			nodes: layout.nodes.map((n) => {
				const at = moved.get(n.id);
				return at ? { ...n, position: at } : n;
			}),
		};
		const result = annotationDrop({
			annotations,
			layout: final,
			dragged: dragged.map((n) => n.id),
			center: cardCenter(moved.get(node.id) ?? node.position),
			detach: event.altKey,
		});
		if (hasDropEffect(result)) dropEdit.drop(result);
	};
	// 选中几个节点时贴在它们上方的工具条（拖动时不显示）；节点在注释框、子流程区域里时让到框的标题上方。
	const toolbarEdit = editable && !drag ? annotationEdit : undefined;
	const picked = toolbarEdit ? multipleNodes(selection) : null;
	const pickedBounds = useMemo(() => {
		if (!picked) return null;
		const at = layout.nodes.flatMap((n) =>
			n.position && picked.includes(n.id) ? [n.position] : [],
		);
		if (at.length < 2) return null;
		const x0 = Math.min(...at.map((p) => p.x));
		const x1 = Math.max(...at.map((p) => p.x)) + NODE_SIZE.width;
		const tops = [
			...at.map((p) => p.y),
			// 卡片中心落在框里就算（不是成员也会被框的标题挡住）。
			...boxes.flatMap((b) =>
				at.some((p) => boxContains(b.box, cardCenter(p))) ? [b.box.y - ANNOTATION_TITLE_SPACE] : [],
			),
			...subflowRegions(layout).flatMap((r) =>
				r.members.some((id) => picked.includes(id)) ? [r.box.y] : [],
			),
		];
		return { x: (x0 + x1) / 2, y: Math.min(...tops) };
	}, [picked, layout, boxes]);

	// —— 右键菜单：关闭时保留对象，退场动画期间内容不变 ——
	const [menuState, setMenuState] = useState<{ target: CanvasMenuTarget; open: boolean } | null>(
		null,
	);
	/** 画布区域拿到焦点。 */
	const focusRegion = useCallback(() => {
		wrapper.current?.focus({ preventScroll: true });
	}, []);
	/** 空白处的菜单：菜单关闭后焦点回到画布区域（ui/context-menu 交还给打开前的焦点）。 */
	const openPaneMenu = useCallback(
		(client: Position) => {
			focusRegion();
			setMenuState({
				target: { kind: "pane", client },
				open: true,
			});
		},
		[focusRegion],
	);
	/**
	 * 连线菜单：右键的连线选中（高亮），节点取消选中；连线不能聚焦，菜单关闭后焦点回到画布区域。
	 * 只读时（运行状态、版本对比）连线没有菜单，右键连线等同于右键空白处。
	 */
	const openEdgeMenu = useCallback(
		(edge: DocEdge, client: Position) => {
			if (!editable || !menu) {
				openPaneMenu(client);
				return;
			}
			onSelect(NO_SELECTION);
			store.getState().addSelectedEdges([edgeId(edge)]);
			focusRegion();
			setMenuState({ target: { kind: "edge", edge, client }, open: true });
		},
		[editable, menu, onSelect, store, focusRegion, openPaneMenu],
	);
	const context = useMemo<CanvasContextValue>(
		() => ({
			info,
			selection,
			ports,
			grounds,
			decorateNode,
			decorateEdge,
			enteringEdges,
			regionMeta,
			fit,
		}),
		[info, selection, ports, grounds, decorateNode, decorateEdge, enteringEdges, regionMeta, fit],
	);
	useEffect(() => {
		const onResize = () => reframe(0) || fitToRef.current(0);
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, [reframe]);
	const touched = useRef(false);
	const touch = () => {
		touched.current = true;
	};
	useEffect(() => {
		const el = wrapper.current;
		if (!refitOnResize || !el) return;
		let initial = true;
		const observer = new ResizeObserver(() => {
			if (initial) {
				initial = false;
				return;
			}
			if (!touched.current) fitToRef.current(0);
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, [refitOnResize]);

	/** 节点不在可见区域（扣掉悬浮控件）里时，把它移到可见区域中央；返回镜头有没有移动。 */
	const reveal = useCallback(
		(id: string): boolean => {
			const node = flow.getInternalNode(id);
			const el = wrapper.current;
			if (!node || !el) return false;
			const viewport = flow.getViewport();
			const { zoom } = viewport;
			const { x: nx, y: ny } = node.internals.positionAbsolute;
			// 运行状态下卡片会长高：按量出来的高度判断。
			const height = node.measured.height ?? NODE_HEIGHT;
			const W = el.clientWidth;
			const H = el.clientHeight;
			const rect = { x: nx, y: ny, width: NODE_WIDTH, height };
			if (rectInView(rect, { viewport, size: { width: W, height: H }, area })) return false;
			const cx = area.left + (W - area.left - area.right) / 2;
			const cy = area.top + (H - area.top - area.bottom) / 2;
			forgetFraming();
			void flow.setViewport(
				{
					x: cx - (nx + NODE_WIDTH / 2) * zoom,
					y: cy - (ny + height / 2) * zoom,
					zoom,
				},
				{ duration: viewportDuration(VIEWPORT_MS) },
			);
			return true;
		},
		[flow, area, forgetFraming],
	);
	/**
	 * 打开节点菜单：先让节点卡片拿到焦点（菜单关闭后焦点回到它），只选中这个节点（多选时也收成单选：
	 * 菜单里的操作都作用于一个节点，多选没有菜单，用多选新建注释框在浮动工具条上，#818）。
	 */
	const openNodeMenu = (id: string, at?: Position) => {
		const node = nodes.find((n) => n.id === id);
		const card = wrapper.current?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(id)}"]`);
		if (!menu || !node || !card) return;
		card.focus({ preventScroll: true });
		onSelect(selectNode(id));
		setMenuState({
			target: { kind: "node", id, node: node.data.node, anchor: at ?? card },
			open: true,
		});
	};

	// 删除选中的节点和连线（Delete / Backspace）：照 React Flow 自己的删除键处理（useGlobalKeyHandler）做，走同一条
	// deleteElements（onBeforeDelete 把节点整组交给使用方）。React Flow 自己的删除键是挂在 window 上的，不管焦点在哪个面板里
	// 都会触发（检查器里点一下不是输入框的地方、按钮、页签上按 Backspace 就删了节点，#461），所以关掉它（deleteKeyCode），
	// 改由快捷键注册表里的 `canvas-delete` / `canvas-delete-backspace` 绑定（canvasOnly，只在焦点在画布区域里时生效；
	// 检查器、大纲、输入框、弹窗里不触发）。
	const deleteSelected = () => {
		const nodes = flow.getNodes().filter((n) => n.selected);
		const edges = flow.getEdges().filter((e) => e.selected);
		if (nodes.length === 0 && edges.length === 0) return false;
		void flow.deleteElements({ nodes, edges });
		store.setState({ nodesSelectionActive: false });
		return true;
	};

	useCanvasKeyboard(wrapper, {
		nodes,
		edges,
		selection,
		editable,
		onSelect,
		onEnter,
		reveal,
		openNodeMenu,
		stopFollowing,
	});

	// 删除选中的节点和连线：Delete 和 Backspace 在快捷键注册表里各登记一行（canvasOnly：焦点在检查器、大纲等面板里不生效）。
	useShortcut("canvas-delete", deleteSelected, editable);
	useShortcut("canvas-delete-backspace", deleteSelected, editable);
	useShortcut("canvas-fit", fit);
	useShortcut(
		"canvas-follow",
		() => follow?.onChange(!follow.active),
		follow !== undefined && !follow.disabled,
	);
	useShortcut("canvas-pointer", () => setTool("pointer"));
	useShortcut("canvas-hand", () => setTool("hand"));
	useShortcut("canvas-minimap", toggleMinimap);
	useShortcut("canvas-inspector", () => inspector?.onToggle(), inspector !== undefined);
	useShortcut("canvas-outline", () => outline?.onToggle(), outline !== undefined);

	return (
		<FlowCanvasContext.Provider value={context}>
			{/* biome-ignore lint/a11y/useSemanticElements: 画布容器需要可聚焦（Esc 后焦点回到这里），section 不合适 */}
			<div
				ref={wrapper}
				role="region"
				aria-label={label}
				data-canvas-region=""
				aria-describedby={hintId}
				// biome-ignore lint/a11y/noNoninteractiveTabindex: 画布区域是键盘入口：Tab 进入后用方向键浏览节点，Esc 退回这里后 Tab 继续往后走
				tabIndex={0}
				onPointerDownCapture={touch}
				onWheelCapture={touch}
				onKeyDownCapture={touch}
				data-lod={false}
				data-lod-far={false}
				data-tool={tool}
				style={{ "--canvas-zoom": 1 } as React.CSSProperties}
				className={cn(
					// 画布铺满视口，焦点环画在内侧（docs/DESIGN-SYSTEM.md §7）。React Flow、工具条和检查器会盖住画布区域自己的轮廓，
					// 所以焦点环再画在最上层的 ::after 上。
					"absolute inset-0 overflow-hidden bg-surface-inset -outline-offset-2",
					"after:pointer-events-none after:absolute after:inset-0 after:z-20 focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring",
					String.raw`[&_.react-flow\_\_viewport-portal]:pointer-events-none`,
					String.raw`data-[tool=hand]:[&_.react-flow\_\_pane]:cursor-grab data-[tool=hand]:[&_.react-flow\_\_node]:cursor-grab`,
					// 框选的矩形用中性的选中色；框选结束后 React Flow 画在选中节点外面的可拖动矩形不要
					// （它盖住框里没选中的节点；整组拖动直接拖任意一个选中的节点）。
					// 类名里的下划线在 Tailwind 的任意值里会变成空格，要转义成 \_。
					"[--xy-selection-background-color:var(--focus-halo)] [--xy-selection-border:1px_dashed_var(--primary)]",
					String.raw`[&_.react-flow\_\_nodesselection]:hidden`,
				)}
			>
				<p id={hintId} hidden>
					方向键沿链浏览节点，↓ ↑ 进出子流程{editable && "，按住 Shift 加选"}，Esc 取消选中
				</p>
				{/* 读屏的实时区域：跟随执行因为拖动画布或键盘选到视野外而关闭时在这里播报。 */}
				<output aria-live="polite" className="sr-only">
					{announcement}
				</output>
				<ReactFlow<SfNode, SfEdge>
					nodes={shownNodes}
					edges={edges}
					nodeTypes={nodeTypes}
					edgeTypes={edgeTypes}
					onNodesChange={handleNodesChange}
					onEdgesChange={handleEdgesChange}
					onConnect={onConnect}
					onConnectEnd={onConnectEnd}
					isValidConnection={isValidConnection}
					onNodeClick={(event, node) =>
						onSelect(
							editable && (event.metaKey || event.ctrlKey)
								? toggleNode(selection, node.id)
								: selectNode(node.id),
						)
					}
					onPaneClick={() => {
						onSelect(NO_SELECTION);
						// 拖动画布的手势拦掉了 mousedown 的默认行为，点空白处时焦点不会自己移过来：手动聚焦画布区域。
						focusRegion();
					}}
					// 有事件的移动是用户在拖动或滚轮缩放画布；程序平移（跟随、适配视图、定位节点）的事件是 null。
					// stopFollowing 在这里同步清掉跟随待收尾的那次平移：拖动结束的 onMoveEnd 在下一轮才来，
					// 到那时 pending 已经没了，不会把用户拖到的镜头再框回执行中的节点。
					onMove={(event) => {
						if (event) stopFollowing("manual");
					}}
					// 跟随自己那次平移结束了：落点不是目标（被 mousedown 打断，见 use-follow-camera 的 finishFraming）就补框。
					// 用户拖动会先走上面的 onMove 关掉跟随，这里的空操作。
					onMoveEnd={(event, viewport) => finishFraming(event, viewport)}
					onPaneContextMenu={(event) => {
						event.preventDefault();
						openPaneMenu({ x: event.clientX, y: event.clientY });
					}}
					// 点选连线时节点取消选中：之后按 Delete 只删这条连线。
					onEdgeClick={() => onSelect(NO_SELECTION)}
					onEdgeContextMenu={(event, edge) => {
						event.preventDefault();
						openEdgeMenu(docEdgeOf(edge), { x: event.clientX, y: event.clientY });
					}}
					onNodeDragStart={dropEdit ? trackDrag : undefined}
					onNodeDrag={dropEdit ? trackDrag : undefined}
					onNodeDragStop={dropEdit ? endDrag : undefined}
					onNodeContextMenu={(event, node) => {
						if (!menu) return;
						event.preventDefault();
						// 键盘触发的 contextmenu 事件（没有按右键）贴着节点卡片打开。
						openNodeMenu(
							node.id,
							event.button === 2 ? { x: event.clientX, y: event.clientY } : undefined,
						);
					}}
					// 选中的节点整组交给使用方，入口节点也在内（React Flow 不把它算进要删的节点）：由使用方跳过并说明。
					// 没有选中节点时（选中的是连线）由 React Flow 删掉连线。
					onBeforeDelete={async () => {
						if (selection.kind !== "nodes" || !onDeleteNodes) return true;
						onDeleteNodes(selection.ids);
						return false;
					}}
					nodesDraggable={canEdit}
					nodesConnectable={canEdit}
					// 不能拖动连线的端点改接（#817）：没有 onReconnect 时 React Flow 本来也不画改接的拖动区，这里写明。
					edgesReconnectable={false}
					// 键盘焦点只有一种走法：Tab 停在画布区域，方向键选中节点并把焦点移到节点卡片上。
					nodesFocusable={false}
					edgesFocusable={false}
					elementsSelectable
					selectNodesOnDrag={false}
					// 删除键由上面的监听处理（只在焦点在画布上时），不用 React Flow 挂在 window 上的那个。
					deleteKeyCode={null}
					// 加选、减选由 onNodeClick 按点击时的 Ctrl/⌘ 处理：React Flow 的多选键只翻转它自己的 selected，
					// 这里的选中是受控的。Shift 框选是替换：React Flow 一开始框选就把原来选中的节点报告为取消选中
					// （withSelectChanges 照着改），只有 Ctrl/⌘ + 点击是加选。框选只在可编辑、指针工具下：抓手工具下按住 Shift 拖动仍是平移。
					multiSelectionKeyCode={null}
					selectionKeyCode={canEdit ? "Shift" : null}
					disableKeyboardA11y
					minZoom={MIN_ZOOM}
					maxZoom={MAX_ZOOM}
					colorMode="dark"
					proOptions={{ hideAttribution: true }}
					ariaLabelConfig={{ "minimap.ariaLabel": "小地图" }}
				>
					<ZoomVariables target={wrapper} />
					<AnnotationBoxes
						layout={layout}
						boxes={boxes}
						selected={selectedAnnotation(selection)}
						onSelect={editable ? pickAnnotation : undefined}
						onHover={setHoveredAnnotation}
						onMove={canEdit ? onNodesChange : undefined}
						edit={editable ? annotationEdit : undefined}
						toolbar={!drag}
						dropTarget={drop?.join?.id ?? null}
					/>
					{picked && pickedBounds && toolbarEdit && (
						<ViewportPortal>
							<div
								className="absolute"
								style={{ left: pickedBounds.x, top: pickedBounds.y - SELECTION_TOOLBAR_GAP }}
							>
								<SelectionToolbar ids={picked} edit={toolbarEdit} />
							</div>
						</ViewportPortal>
					)}
					{hint && grabbedAt && (
						<ViewportPortal>
							<output
								className="pointer-events-none absolute z-10 w-max origin-top -translate-x-1/2 rounded-md border border-border-strong bg-muted px-2 py-1 text-meta text-foreground shadow-menu [scale:calc(1/var(--canvas-zoom))]"
								style={{
									left: grabbedAt.x + NODE_SIZE.width / 2,
									top: grabbedAt.y + NODE_SIZE.height + DROP_HINT_GAP,
								}}
							>
								{/* 句子里拼着注释框的标题（成员写的）：标题在自己的边界上处理。 */}
								<UntrustedParts parts={hint} />
							</output>
						</ViewportPortal>
					)}
					<SubflowRegions
						layout={layout}
						nodes={shownNodes}
						edges={edges}
						onSelect={editable ? selectSubflow : undefined}
					/>
					<Background
						variant={BackgroundVariant.Dots}
						gap={22}
						size={1}
						color="var(--dot-grid)"
						bgColor="var(--surface-inset)"
					/>
					{minimapSlot &&
						createPortal(
							minimap ? (
								<div
									className="border border-border bg-popover pointer-events-auto relative overflow-hidden rounded-lg"
									style={{ width: MINIMAP_SIZE.width, height: MINIMAP_SIZE.height }}
								>
									<Button
										variant="ghost"
										aria-label="收起小地图"
										aria-expanded
										onClick={toggleMinimap}
										className="flex h-8 w-full items-center justify-between rounded-t-lg rounded-b-none border-transparent px-3 text-caption text-muted-foreground"
									>
										概览
										<ChevronDownIcon className="size-[1em]" aria-hidden />
									</Button>
									<div
										className="absolute overflow-hidden"
										style={{
											left: MINIMAP_THUMB.x,
											top: MINIMAP_THUMB.y,
											width: MINIMAP_THUMB.width,
											height: MINIMAP_THUMB.height,
										}}
									>
										<MiniMap<SfNode>
											pannable
											zoomable
											className="m-0! overflow-hidden rounded-md"
											style={{
												position: "relative",
												left: 0,
												top: 0,
												width: MINIMAP_THUMB.width,
												height: MINIMAP_THUMB.height,
											}}
											bgColor={MINIMAP_VIEWPORT_FILL}
											maskColor="var(--scrim)"
											maskStrokeColor={MINIMAP_ACCENT}
											maskStrokeWidth={2}
											nodeBorderRadius={12}
											nodeColor={(n) => minimapLook(decorateNode?.(n.id, n.data.node)?.run).fill}
											nodeStrokeColor={(n) =>
												isNodeSelected(selection, n.id)
													? MINIMAP_ACCENT
													: minimapLook(decorateNode?.(n.id, n.data.node)?.run).stroke
											}
											nodeStrokeWidth={8}
										/>
									</div>
									<MinimapAnnotations root={wrapper} shown={minimap} boxes={boxes} />
								</div>
							) : (
								<Button
									variant="ghost"
									aria-label="展开小地图"
									aria-expanded={false}
									onClick={toggleMinimap}
									className="pointer-events-auto grid place-items-center rounded-lg border-border bg-popover text-body text-ink-subtle hover:bg-popover"
									style={{
										width: MINIMAP_COLLAPSED_SIZE.width,
										height: MINIMAP_COLLAPSED_SIZE.height,
									}}
								>
									<MapIcon className="size-[1.15em]" aria-hidden />
								</Button>
							),
							minimapSlot,
						)}
				</ReactFlow>
				<CanvasDock
					tool={tool}
					onTool={setTool}
					onFit={fit}
					minimap={minimap}
					onToggleMinimap={toggleMinimap}
					outline={outline}
					onZoom={() => stopFollowing("manual")}
					inspector={inspector}
					follow={
						follow && {
							active: follow.active,
							disabled: follow.disabled,
							onToggle: () => follow.onChange(!follow.active),
						}
					}
					start={dockStart}
					tools={dockTools}
					clearLeft={DOCK_LEFT_CLEAR}
					clearRight={insets.right + DOCK_INSPECTOR_GAP}
				/>
				<ContextMenu
					avoidBottom={DOCK_CLEARANCE}
					label={menuState ? MENU_LABEL[menuState.target.kind] : "画布菜单"}
					open={menuState?.open ?? false}
					anchor={menuState ? menuAnchor(menuState.target) : null}
					onOpenChange={(open) => setMenuState((m) => m && { ...m, open })}
				>
					{menuState &&
						(menu?.(menuState.target) ??
							(menuState.target.kind === "pane" ? <FitViewMenuItem /> : null))}
				</ContextMenu>
				{children}
				{/* 小地图的位置槽：放在检查器之后，Tab 顺序是画布 → 工具条 → 检查器 → 小地图。 */}
				<div
					ref={setMinimapSlot}
					className="pointer-events-none absolute left-3 z-10"
					style={{ bottom: minimapUp ? MINIMAP_LIFTED_BOTTOM : FLOAT_GAP }}
				/>
			</div>
		</FlowCanvasContext.Provider>
	);
}
