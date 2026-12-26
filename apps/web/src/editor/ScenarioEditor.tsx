import {
	ANNOTATION_TITLE_SPACE,
	annotationBoxes,
	annotationMembersOfSelection,
	declaredOutputs,
	documentWarnings,
	nodeCardText,
	nodeDisplayName,
	type OrchestrationWarning,
	removeNodes,
	subflowLabels,
	subflowRegions,
	tidyLayout,
} from "@sfly/orchestration";
import {
	type Annotation,
	agentsApi,
	feishuBotsApi,
	type OrchestrationHeadView,
	type OrchestrationView,
	packagesApi,
	type StoredNode,
} from "@sfly/schema";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ReactFlowProvider, useEdgesState, useNodesState, useReactFlow } from "@xyflow/react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useCanvasTopbar } from "#/components/app-shell/AppShell";
import type { AnnotationEdit, CanvasInfo } from "#/components/canvas/context";
import { FlowCanvas } from "#/components/canvas/FlowCanvas";
import {
	applyDocument,
	type DocMeta,
	type DocNode,
	fromFlow,
	layoutOf,
	type SfEdge,
	type SfNode,
	toFlow,
} from "#/components/canvas/flow";
import {
	DOCK_SPACE,
	FLOAT_GAP,
	INSPECTOR_MARGIN,
	MIN_ZOOM,
	NODE_HEIGHT,
	NODE_WIDTH,
} from "#/components/canvas/geometry";
import { VIEWPORT_MS, viewportDuration } from "#/components/canvas/motion";
import { usePackageTitles } from "#/components/canvas/package-titles";
import {
	type CanvasSelection,
	keepAnnotation,
	keepNodes,
	latestNode,
	NO_SELECTION,
	selectAnnotation,
	selectedAnnotation,
	selectNode,
	soleNode,
} from "#/components/canvas/selection";
import { notify } from "#/components/feedback/notify";
import { useShortcut } from "#/components/shortcuts";
import { apiQuery } from "#/lib/api";
import { ACTION } from "#/lib/copy";
import { joinMessages, messageParts } from "#/lib/message-parts";
import { BACKGROUND_POLL_MS } from "#/lib/polling";
import { useProject } from "#/lib/project";
import { nodeNameParts } from "#/lib/run-names";
import { fixed, untrustedPlain } from "#/lib/untrusted-text";
import { useNow } from "#/lib/use-now";
import { notifyInvalidatedPresets, splitPresetWarnings } from "#/presets/invalidated-toast";
import { RunDrawer } from "#/run-drawer/RunDrawer";
import { DraftBanner } from "#/versions/DraftBanner";
import { hasDraft } from "#/versions/draft";
import { versionConflictOf } from "#/versions/queries";
import { type EditStart, startEditing, useVersionedDraft } from "#/versions/useVersionedDraft";
import { AddNodeMenu } from "./AddNodeMenu";
import {
	type AddItem,
	type AddRequest,
	addRequest,
	newSubflowNameProblem,
	packageGroups,
	withRunStateInputs,
} from "./add-node";
import {
	applyAnnotationDrop,
	leaveAnnotation,
	newAnnotation,
	updateAnnotation,
	withColor,
	withNode,
} from "./annotations";
import {
	completionTypes,
	publishedNodeInputs,
	usePackageCatalog,
	useRegisteredAgents,
	useRegisteredBots,
} from "./catalog";
import {
	EditorDockTools,
	type EditorMode,
	EditorTopLeft,
	EditorTopRight,
	TOP_GROUP_SPACE,
} from "./EditorChrome";
import { EditorMenu } from "./EditorMenu";
import { useEditHistory } from "./edit-history";
import { editorWarnings } from "./editor-warnings";
import {
	annotationFieldKey,
	FieldDraftsProvider,
	fieldErrorKey,
	useFieldDraftStore,
} from "./field-drafts";
import { focusField } from "./inspector/fields";
import {
	type FocusRequest,
	Inspector,
	type InspectorContext,
	type ScenarioTab,
} from "./inspector/Inspector";
import { CanvasWidthContext, useInspectorWidth } from "./inspector/inspector-width";
import { OUTLINE_WIDTH, OutlinePanel } from "./OutlinePanel";
import { canvasOutline } from "./outline";
import { placeNewNode } from "./place-new-node";
import { RemovedNodesBanner } from "./RemovedNodesBanner";
import {
	RunStateBadge,
	RunStateInspector,
	RunTopRight,
	useRunDecorations,
} from "./run-state/RunState";
import { useCanvasRun, useRunFlow } from "./run-state/use-canvas-run";
import { useRunMotion } from "./run-state/use-run-motion";
import { useUndoNotice } from "./undo-notice";
import { useConnectionRules } from "./use-connection-rules";
import { documentFieldErrors, type FieldError, warningsSummary } from "./validation";

/** 检查器右边距。 */

/** 定位节点、注释框时四周至少留出的空白（屏幕像素）。 */
const LOCATE_MARGIN = 48;
/** 定位到节点、注释框时缩放至少到这里（看得清第二行），已经更大时不缩小。 */
const LOCATE_ZOOM = 0.75;

/**
 * 编排画布：在壳层的画布凹槽里（#1402），画布铺满凹槽；顶部控件（左：返回 / 场景名 / 版本 / 检查状态，
 * 右：未保存状态 / 版本历史 / 保存 / 模式切换 / 校验 / 运行）portal 进壳层顶栏的插槽，
 * 其余相对凹槽定位——底部工具条，左下小地图，右侧检查器，左侧大纲，运行抽屉也装在凹槽里。
 * 本地草稿与显式保存版本沿用 useVersionedDraft（刷新不丢失；保存时以编辑起点为 base_version，冲突不自动合并）。
 * 「运行状态」模式（#41，`initialRun` 来自 `?run=`，否则取最近一次运行）：画布只读，显示运行绑定的版本并叠加
 * 节点状态，检查器换成运行摘要；编辑中的草稿保留不动，切回编辑模式即恢复。
 */
export function ScenarioEditor({
	orchestration,
	head,
	initialRun,
	initialNode,
	initialSettings,
}: {
	orchestration: OrchestrationView;
	head: OrchestrationHeadView;
	initialRun?: string;
	/** 打开时选中的节点（运行抽屉里预检问题的「前往」）。 */
	initialNode?: string;
	/** 打开时场景设置停在哪一页（运行监控概览的「设置关注项」直接去「关注项」页）。 */
	initialSettings?: ScenarioTab;
}) {
	// 编辑起点：本地草稿（刷新不丢失）或最新版本；放弃本地修改后用最新版本重建画布。
	const [start, setStart] = useState(() => startEditing(orchestration.id, head));
	return (
		<ReactFlowProvider key={start.nonce}>
			<Editor
				orchestration={orchestration}
				start={start}
				initialRun={initialRun}
				initialNode={initialNode}
				initialSettings={initialSettings}
				onReload={(latest) => setStart(startEditing(orchestration.id, latest, start.nonce + 1))}
			/>
		</ReactFlowProvider>
	);
}

const cardOf = (id: string) =>
	document.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(id)}"]`);

/**
 * 让刚放到画布上的节点卡片拿到焦点。React Flow 量好新节点的尺寸之前卡片是隐藏的，不能聚焦：
 * 还没显示出来时下一帧再试（最多约半秒）。
 */
function focusNewCard(id: string, frames = 30) {
	const card = cardOf(id);
	if (card && getComputedStyle(card).visibility === "visible") card.focus();
	else if (frames > 0) requestAnimationFrame(() => focusNewCard(id, frames - 1));
}

function Editor({
	orchestration,
	start,
	initialRun,
	initialNode,
	initialSettings,
	onReload,
}: {
	orchestration: OrchestrationView;
	start: EditStart;
	initialRun?: string;
	initialNode?: string;
	initialSettings?: ScenarioTab;
	onReload: (head: OrchestrationHeadView) => void;
}) {
	const project = useProject();
	const flow = useReactFlow<SfNode, SfEdge>();
	const initial = useMemo(() => toFlow(start.document), [start.document]);
	const [nodes, setNodes, onNodesChange] = useNodesState<SfNode>(initial.nodes);
	const [edges, setEdges, onEdgesChange] = useEdgesState<SfEdge>(initial.edges);
	const [meta, setMeta] = useState<DocMeta>({
		default_agent: start.document.default_agent,
		packages: start.document.packages,
		// 加入注释框之前存下的本地草稿里没有这个字段。
		annotations: start.document.annotations ?? [],
	});
	const [selection, setSelection] = useState<CanvasSelection>(() =>
		initialNode ? selectNode(initialNode) : NO_SELECTION,
	);
	/** 画布凹槽（本组件根元素）：宽高从它量，宽度上限、定位、适配都按凹槽算，不按窗口。 */
	const [well, setWell] = useState<HTMLDivElement | null>(null);
	const [wellSize, setWellSize] = useState({ width: 0, height: 0 });
	useLayoutEffect(() => {
		if (!well) return;
		const measure = () => setWellSize({ width: well.clientWidth, height: well.clientHeight });
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(well);
		return () => observer.disconnect();
	}, [well]);
	const wellWidth = wellSize.width > 0 ? wellSize.width : undefined;
	const topbar = useCanvasTopbar();
	const [inspectorOpen, setInspectorOpen] = useState(true);
	const inspectorWidth = useInspectorWidth(wellWidth);
	/** 检查器（实际宽度 + 右边距）占住的宽度：适配视图与定位节点时避开。 */
	const inspectorSpace = inspectorOpen ? inspectorWidth + INSPECTOR_MARGIN : 0;
	const [outlineOpen, setOutlineOpen] = useState(false);
	const [outlineQuery, setOutlineQuery] = useState("");
	/** 大纲（宽度 + 左边距）占住的宽度：适配视图与定位节点时避开。 */
	const outlineSpace = outlineOpen ? OUTLINE_WIDTH + FLOAT_GAP : 0;
	const [triggering, setTriggering] = useState(false);
	const inspectorRef = useRef<HTMLElement>(null);
	const drafts = useFieldDraftStore();
	const [mode, setMode] = useState<EditorMode>(initialRun ? "run" : "edit");
	useShortcut("canvas-mode-edit", () => setMode("edit"));
	useShortcut("canvas-mode-run", () => setMode("run"));

	const packages = useQuery(apiQuery(packagesApi.list, { params: { project } }));
	// 开发版本的声明取自 Agent 上报的元信息：保存成功后再刷新一次（下面的 onSuccess），不等下一轮轮询（BACKGROUND_POLL_MS）。
	const agents = useQuery({
		...apiQuery(agentsApi.list, { params: { project } }),
		refetchInterval: BACKGROUND_POLL_MS,
	});
	const agentList = agents.data?.agents ?? [];
	const bots = useQuery({
		...apiQuery(feishuBotsApi.list, { params: { project } }),
		refetchInterval: BACKGROUND_POLL_MS,
	});
	const botList = bots.data?.bots ?? [];
	const titleOf = usePackageTitles();

	// —— 撤销 / 重做：修改场景的操作都先记下修改前的状态（edit-history.ts） ——
	const history = useEditHistory(
		{ nodes, edges, meta, drafts: drafts.drafts },
		{ nodes: setNodes, edges: setEdges, meta: setMeta, drafts: drafts.replace },
		{ nodes: onNodesChange, edges: onEdgesChange },
	);

	const undoNotice = useUndoNotice(history.version);

	const doc = useMemo(() => fromFlow(nodes, edges, meta), [nodes, edges, meta]);
	const regionBoxes = useMemo(() => subflowRegions(doc).map((r) => r.box), [doc]);
	// 结构、包版本锁定、引用的静态检查，与控制面保存时返回的警告是同一套规则。
	const catalog = usePackageCatalog(doc, agentList);
	// 「复制输出引用」列输出用的：每个节点按自己的表单那份声明取（开发版本检查跳过时也有，不影响检查用的 catalog）。
	const menuTypes = useMemo(
		() => completionTypes(doc, catalog, agentList),
		[doc, catalog, agentList],
	);
	const registered = useRegisteredAgents(agents.data?.agents);
	const registeredBots = useRegisteredBots(bots.data?.bots);
	const warnings = useMemo(
		() =>
			editorWarnings(() =>
				documentWarnings(doc, catalog, { agents: registered, feishuBots: registeredBots }),
			),
		[doc, catalog, registered, registeredBots],
	);
	const versioning = useVersionedDraft(orchestration.id, start, doc);
	const warningsByNode = useMemo(() => {
		const map = new Map<string, OrchestrationWarning[]>();
		for (const w of warnings) {
			if (w.node_id) map.set(w.node_id, [...(map.get(w.node_id) ?? []), w]);
		}
		return map;
	}, [warnings]);
	// 阻止保存的字段错误：文档本身不合法，或输入框里还有没生效的值。
	const fieldErrors = useMemo((): FieldError[] => {
		const pending = [...drafts.drafts].map(([key, d]): FieldError => {
			const [nodeId = "", ...field] = key.split("/");
			return { nodeId, field: field.join("/"), message: d.error, draft: true };
		});
		return [...documentFieldErrors(doc), ...pending];
	}, [doc, drafts.drafts]);
	const shownErrors = useMemo(
		() => fieldErrors.filter((e) => !(e.draft || e.typed) || drafts.touched.has(fieldErrorKey(e))),
		[fieldErrors, drafts.touched],
	);
	const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(null);

	const info: CanvasInfo = useMemo(
		() => ({
			defaultAgent: meta.default_agent,
			titleOf,
			packages: meta.packages,
			subflowLabelOf: subflowLabels(doc),
			warnings: warningsByNode,
		}),
		[meta, titleOf, warningsByNode, doc],
	);

	// —— 运行状态模式：只读显示运行绑定的版本，叠加节点状态 ——
	const runState = useCanvasRun(orchestration.id, initialRun, mode === "run");
	const readyRun = runState.status === "ready" ? runState : undefined;
	// 运行绑定的版本锁定的节点包（节点菜单「复制输出引用」按它列出输出）。
	const runCatalog = usePackageCatalog(readyRun?.doc, agentList);
	const runMenuTypes = useMemo(
		() => (readyRun?.doc ? completionTypes(readyRun.doc, runCatalog, agentList) : runCatalog),
		[readyRun?.doc, runCatalog, agentList],
	);
	const runNow = useNow(readyRun?.run.status === "running");
	const decorations = useRunDecorations(
		readyRun?.run,
		readyRun?.overlay,
		readyRun?.metrics,
		runNow,
	);
	const runFlow = useRunFlow(readyRun?.doc, nodes);
	const runInfo: CanvasInfo = useMemo(
		() =>
			readyRun?.doc
				? {
						defaultAgent: readyRun.doc.default_agent,
						titleOf,
						packages: readyRun.doc.packages,
						subflowLabelOf: subflowLabels(readyRun.doc),
						warnings: new Map(),
					}
				: info,
		[readyRun?.doc, titleOf, info],
	);
	const running = mode === "run";
	// 只读快照（01-C）：画布显示已保存的版本，不可编辑；编辑中的草稿保留不动，切回编辑即恢复。
	const readOnly = mode === "readonly";
	const editing = mode === "edit";
	const snapshot = useMemo(
		() => (readOnly ? toFlow(versioning.base.document) : undefined),
		[readOnly, versioning.base.document],
	);
	// 跟着执行推进的动效（刚变成执行中的连线、跟随执行）只在运行状态下有。
	const runMotion = useRunMotion(
		running ? readyRun?.run : undefined,
		running ? readyRun?.overlay : undefined,
		running ? runFlow?.edges : undefined,
	);
	const shownNodes = running && runFlow ? runFlow.nodes : snapshot ? snapshot.nodes : nodes;
	const shownEdges = running && runFlow ? runFlow.edges : snapshot ? snapshot.edges : edges;
	const shownAnnotations =
		running && runFlow && readyRun?.doc
			? readyRun.doc.annotations
			: readOnly
				? (versioning.base.document.annotations ?? [])
				: meta.annotations;
	// 选中的节点或注释框可能不在画布上：撤销了添加、运行绑定的版本里没有它。
	const visibleSelection = keepAnnotation(
		keepNodes(selection, (id) => shownNodes.some((n) => n.id === id)),
		(id) => shownAnnotations.some((a) => a.id === id),
	);
	// 运行状态下画布只读、不能多选也不能选中注释框：编辑时选中的一组节点只显示最近选中的那个，
	// 切回编辑模式还是原来那组。
	const shownSelection = useMemo(
		() =>
			running
				? visibleSelection.kind === "annotation"
					? NO_SELECTION
					: latestNode(visibleSelection)
				: visibleSelection,
		[running, visibleSelection],
	);
	const nodeOf = (id: string) => shownNodes.find((n) => n.id === id)?.data.node;

	const docRef = useRef(doc);
	docRef.current = doc;
	const { isValidConnection, onConnect, onConnectEnd } = useConnectionRules(
		docRef,
		history.checkpoint,
		setEdges,
	);
	const [adding, setAdding] = useState<AddRequest | null>(null);

	/**
	 * 把画布上的一块（节点卡片、注释框连同框外上方 `above` 高的标题）放到没被检查器和大纲占住的那部分画布的中间：
	 * 缩放至少到 LOCATE_ZOOM，放不下时缩小到放得下（不小于 MIN_ZOOM）。
	 */
	const centerOn = useCallback(
		(r: { x: number; y: number; w: number; h: number }, above = 0) => {
			const room = {
				w: wellSize.width - inspectorSpace - outlineSpace - 2 * LOCATE_MARGIN,
				h: wellSize.height - TOP_GROUP_SPACE - DOCK_SPACE - 2 * LOCATE_MARGIN,
			};
			const fits = Math.min(room.w / r.w, room.h / (r.h + above));
			const zoom = Math.max(MIN_ZOOM, Math.min(Math.max(flow.getZoom(), LOCATE_ZOOM), fits));
			void flow.setCenter(
				r.x + r.w / 2 + (inspectorSpace - outlineSpace) / 2 / zoom,
				r.y + r.h / 2 - above / 2,
				{ zoom, duration: viewportDuration(VIEWPORT_MS) },
			);
		},
		[flow, inspectorSpace, outlineSpace, wellSize.width, wellSize.height],
	);
	/** 选中并定位到某个节点（检查结果、调度关系、触发预检里的「前往」）。 */
	const locate = useCallback(
		(id: string) => {
			setSelection(selectNode(id));
			const node = flow.getNode(id);
			if (node) {
				const { x, y } = node.position;
				centerOn({ x, y, w: NODE_WIDTH, h: node.measured?.height ?? NODE_HEIGHT });
			}
		},
		[flow, centerOn],
	);
	/** 视口里没被顶栏和检查器占住的那部分的中心（画布坐标）：不接在链上的新节点（子流程入口）放在这里。 */
	const viewportCenter = () =>
		flow.screenToFlowPosition({
			x: (wellSize.width - inspectorSpace) / 2,
			y: wellSize.height / 2,
		});
	/**
	 * 把文档操作（@sfly/orchestration 的 chain-edits、removeNodes）的结果写回画布，算一步撤销；
	 * 删除节点时同步更新过的注释框一起写回。
	 */
	const applyEdit = (
		next: Pick<typeof doc, "nodes" | "edges"> & { annotations?: readonly Annotation[] },
	) => {
		const applied = applyDocument(nodes, edges, next);
		history.checkpoint();
		setNodes(applied.nodes);
		setEdges(applied.edges);
		const { annotations } = next;
		if (annotations && annotations !== meta.annotations) {
			setMeta((m) => ({ ...m, annotations: [...annotations] }));
		}
	};
	/** 改注释框，算一步撤销；`key` 相同的连续修改（同一个注释框的标题输入）合成一步。 */
	const changeAnnotations = (
		update: (annotations: readonly Annotation[]) => Annotation[],
		key?: string,
	) => {
		history.checkpoint(key);
		setMeta((m) => ({ ...m, annotations: update(m.annotations) }));
	};
	/**
	 * 用选中的一组节点新建注释框（只有多选的浮动工具条，#818），算一步撤销：节点全被选中的子流程记为子流程成员，
	 * 其余记为节点成员；选中它，标题输入框拿到焦点（默认标题整段选中）。
	 */
	const addAnnotationAround = (ids: readonly string[]) => {
		const created = newAnnotation(meta.annotations, annotationMembersOfSelection(doc, ids));
		changeAnnotations((list) => [...list, created]);
		setSelection(selectAnnotation(created.id));
		setInspectorOpen(true);
		focusField(annotationFieldKey(created.id, "title"), { select: true });
	};
	/**
	 * 删除注释框（只有检查器的删除按钮，#818），成员节点不动。按钮随检查器一起消失，焦点回到画布区域
	 * （用键盘删的接着用方向键浏览节点，不掉到 body 上）。
	 */
	const deleteAnnotation = (id: string) => {
		changeAnnotations((list) => list.filter((a) => a.id !== id));
		setSelection(NO_SELECTION);
		document.querySelector<HTMLElement>("[data-canvas-region]")?.focus();
	};
	/** 选中注释框（检查结果里的「前往」）。 */
	const locateAnnotation = (id: string) => {
		setSelection(selectAnnotation(id));
		setInspectorOpen(true);
	};
	/**
	 * 删除节点（Delete 键、节点菜单、检查器的删除按钮；多选时是整组）：每个都是恰好一进一出时前后自动接上，
	 * 入口节点跳过；整组算一步撤销。
	 */
	const deleteNodes = (ids: readonly string[]) => {
		const edit = removeNodes(doc, ids);
		if (!edit.ok) {
			notify.warning(messageParts(edit));
			return;
		}
		for (const id of edit.removed) drafts.clear(`${id}/`);
		setSelection((s) => keepNodes(s, (n) => !edit.removed.includes(n)));
		applyEdit(edit.doc);
		// 误删可以马上撤销：通知里的「撤销」就是撤销栈里的这一步（之后有了别的修改就收起，见 undo-notice.ts）。
		const [only] = edit.removed;
		const removedNode = doc.nodes.find((n) => n.id === only);
		const label =
			edit.removed.length === 1 && only !== undefined
				? [
						fixed`已删除节点 `,
						...nodeNameParts({
							node_id: only,
							display_name: removedNode && nodeDisplayName(removedNode),
						}),
					]
				: `已删除 ${edit.removed.length} 个节点`;
		undoNotice.show(() =>
			notify.success(label, { action: { label: ACTION.undo, onClick: history.undo } }),
		);
		const reasons = [...new Map(edit.skipped.map((s) => [s.reason, messageParts(s)])).values()];
		if (reasons.length > 0) notify.warning([...joinMessages(reasons, "；"), fixed`，已跳过`]);
	};
	const updateNode = (id: string, node: DocNode) => {
		// 同一个节点上连续的输入合并为一步撤销。
		history.checkpoint(`node:${id}`);
		setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { node } } : n)));
	};

	// —— 大纲（OutlinePanel）：按注释框分组列出画布上的节点，搜索，点一下定位 ——
	const shownInfo = running ? runInfo : info;
	const outline = useMemo(() => {
		const byId = new Map(shownNodes.map((n) => [n.id, n.data.node]));
		return canvasOutline(
			{ ...layoutOf(shownNodes, shownEdges), annotations: shownAnnotations },
			(id) => {
				const node = byId.get(id);
				return node ? nodeCardText(node, shownInfo).title : id;
			},
			outlineQuery,
		);
	}, [shownNodes, shownEdges, shownAnnotations, shownInfo, outlineQuery]);
	/**
	 * 定位到注释框：框放在没被检查器和大纲占住的那部分画布的中间，放不下时缩小到放得下；编辑模式下同时选中它
	 * （运行状态下不能选中注释框）。
	 */
	const locateAnnotationBox = (id: string) => {
		if (!running) setSelection(selectAnnotation(id));
		const found = annotationBoxes({
			...layoutOf(shownNodes, shownEdges),
			annotations: shownAnnotations,
		}).find((b) => b.annotation.id === id);
		if (!found) return;
		centerOn(found.box, ANNOTATION_TITLE_SPACE);
	};

	// —— 注释框：浮动工具条、把节点拖进拖出（FlowCanvas 的 annotationEdit）；改标题、删除只在检查器里（#817、#818）——
	const annotationActions: AnnotationEdit = {
		setColor: (id, color) =>
			changeAnnotations((list) => updateAnnotation(list, id, (a) => withColor(a, color))),
		create: addAnnotationAround,
		// 不另记一步撤销：拖动开始时已经记下了，松手时改的注释框和这次拖动合成一步。
		drop: (drop) =>
			setMeta((m) => ({
				...m,
				annotations: [
					...applyAnnotationDrop(
						m.annotations,
						drop,
						drop.join
							? annotationMembersOfSelection(docRef.current, drop.join.nodes)
							: { nodes: [], subflows: [] },
					),
				],
			})),
	};
	const annotationHandlers = useRef(annotationActions);
	annotationHandlers.current = annotationActions;
	// 画布从这里取：始终是同一个对象，渲染不会让注释框重画。
	const annotationEdit = useMemo<AnnotationEdit>(
		() => ({
			setColor: (id, color) => annotationHandlers.current.setColor(id, color),
			create: (ids) => annotationHandlers.current.create(ids),
			drop: (drop) => annotationHandlers.current.drop(drop),
		}),
		[],
	);

	// —— 添加节点（工具条「＋」、/，#816）：接在选中的节点后面，没选中节点时接在主链的链尾（add-node.ts 的 addRequest）——
	const groups = useMemo(
		() => packageGroups(packages.data?.packages, agentList, meta.packages),
		[packages.data, agentList, meta.packages],
	);
	const addNode = (item: AddItem) => {
		const request: AddRequest = adding ?? {};
		setAdding(null);
		const placed = placeNewNode(item, request, {
			doc,
			nodes,
			edges,
			regionBoxes,
			center: viewportCenter,
		});
		if (!placed.ok) {
			notify.warning(messageParts(placed));
			return;
		}
		const { id, after, position } = placed;
		history.checkpoint();
		if (item.kind === "package" && meta.packages[item.package] !== item.version) {
			setMeta((m) => ({ ...m, packages: { ...m.packages, [item.package]: item.version } }));
		}
		setNodes(placed.nodes);
		setEdges(placed.edges);
		setSelection(selectNode(id));
		requestAnimationFrame(() => {
			// 接在来源节点右侧的新节点可能在视口外：移到中央。
			if (after !== undefined) {
				void flow.setCenter(position.x + NODE_WIDTH / 2, position.y + NODE_HEIGHT / 2, {
					zoom: flow.getZoom(),
					duration: viewportDuration(VIEWPORT_MS),
				});
			}
			focusNewCard(id);
		});
	};
	if (running && adding) setAdding(null);
	/**
	 * 菜单里选中一个节点。已发布版本的菜单摘要里没有输入 schema：先读版本的元信息，
	 * 把「运行状态」类型的输入预填成 ${{ run.state }}（缓存里有时同一个微任务就好）；读不到就照常添加。
	 * 内置节点和 dev 版本的节点（Agent 上报的元信息里已经算好）同步添加，不经过这里的等待。
	 * 等待期间菜单关了或重新打开过，就不再添加；用最新的 addNode，不让期间对画布的修改被旧的节点列表盖掉。
	 */
	const queryClient = useQueryClient();
	const addingRef = useRef(adding);
	addingRef.current = adding;
	const addNodeRef = useRef(addNode);
	addNodeRef.current = addNode;
	const pickNode = (item: AddItem) => {
		if (item.kind !== "package" || item.runStateInputs !== undefined) {
			addNode(item);
			return;
		}
		const request = adding;
		void withRunStateInputs(item, (it) => publishedNodeInputs(queryClient, project, it)).then(
			(picked) => {
				if (addingRef.current !== request) return;
				// 同一个菜单只添加一次（等待期间连点两下）。
				addingRef.current = null;
				addNodeRef.current(picked);
			},
		);
	};
	/** 打开添加节点菜单：新节点接在哪按打开时选中的节点算好（addRequest）。 */
	const openAddMenu = () => setAdding(addRequest(doc, soleNode(shownSelection)));
	// 只读快照和运行状态下画布只读：添加、撤销 / 重做、整理布局都不生效（工具条上也不显示）。
	useShortcut("canvas-add", openAddMenu, editing);
	useShortcut("canvas-undo", history.undo, editing);
	useShortcut("canvas-redo", history.redo, editing);
	// —— 整理布局：主链按注释框分段折行，子流程排在触发它的那一行下面（@sfly/orchestration，与初始布局同一套算法） ——
	// 整理之后画布把视图摆到看得清的大小（FlowCanvas 的 tidied）。
	const [tidied, setTidied] = useState(0);
	// 整理之后问一句保留还是还原：「还原」撤销这次整理；之后有了别的修改（或撤销、重做）就收起这条通知，
	// 免得「还原」撤掉的是别的修改（和删除节点之后的「撤销」同一个通知，undo-notice.ts）。
	const tidy = () => {
		const layout = tidyLayout(doc);
		history.checkpoint();
		setNodes((ns) => ns.map((n) => ({ ...n, position: layout.get(n.id) ?? n.position })));
		setTidied((n) => n + 1);
		undoNotice.show(() =>
			notify.success("已整理布局", {
				description: "保留整理后的布局，还是还原到整理之前？",
				action: { label: "还原", onClick: history.undo },
				cancel: { label: "保留", onClick: () => {} },
			}),
		);
	};
	useShortcut("canvas-tidy", tidy, editing);

	const save = () => {
		const first = fieldErrors[0];
		if (first) {
			drafts.touch(fieldErrors.map(fieldErrorKey));
			setInspectorOpen(true);
			if (first.annotationId !== undefined) {
				setSelection(selectAnnotation(first.annotationId));
				focusField(fieldErrorKey(first));
				return;
			}
			if (first.nodeId === undefined) setSelection(NO_SELECTION);
			else if (first.nodeId !== soleNode(selection)) locate(first.nodeId);
			setFocusRequest({ key: fieldErrorKey(first), nonce: Date.now() });
			return;
		}
		if (versioning.save.isPending) return;
		if (!versioning.dirty && versioning.base.version > 0) {
			notify.info("没有未保存的修改");
			return;
		}
		versioning.save.mutate(doc, {
			onSuccess: (saved) => {
				void agents.refetch();
				const { presets, rest } = splitPresetWarnings(saved.warnings);
				notify.success(
					`已保存为版本 ${saved.number}`,
					rest.length > 0 ? { description: warningsSummary(rest) } : undefined,
				);
				notifyInvalidatedPresets(presets);
			},
			onError: (error) => {
				if (!versionConflictOf(error)) {
					notify.error("保存失败", { description: error.message });
				}
			},
		});
	};
	useShortcut("canvas-save", save, editing);
	useShortcut("canvas-run", () => setTriggering(true), editing);

	const context: InspectorContext = {
		orchestrationId: orchestration.id,
		doc,
		saved: versioning.base.document,
		catalog,
		info,
		packages: packages.data?.packages,
		agents: agentList,
		agentsStatus: agents.data !== undefined ? "ready" : agents.isError ? "failed" : "loading",
		bots: botList,
		warnings,
		shownFieldErrors: shownErrors,
		focusRequest,
		onChangeNode: updateNode,
		onDefaultAgent: (agent) => {
			history.checkpoint();
			setMeta((m) => ({ ...m, default_agent: agent }));
		},
		onLock: (name, version) => {
			history.checkpoint();
			setMeta((m) => ({ ...m, packages: { ...m.packages, [name]: version } }));
		},
		onLocate: locate,
		onDelete: deleteNodes,
		onChangeAnnotation: (next, field) =>
			changeAnnotations(
				(list) => updateAnnotation(list, next.id, () => next),
				field && `annotation:${next.id}:${field}`,
			),
		onDeleteAnnotation: deleteAnnotation,
		onLocateAnnotation: locateAnnotation,
	};

	/**
	 * 焦点移到检查器里第一个可操作的控件：当前页签里的；没有页签的检查器（多选、注释框）里标了 `data-focus-start`
	 * 的区域里的（多选是「删除选中的节点」，注释框是标题输入框），标题区的收起、删除按钮不算。
	 */
	const focusInspector = () => {
		setInspectorOpen(true);
		requestAnimationFrame(() => {
			const aside = inspectorRef.current;
			const target = aside?.querySelector<HTMLElement>(
				':is([role="tabpanel"], [data-focus-start]) :is(input, select, textarea, button, [contenteditable="true"]):not([disabled])',
			);
			(target ?? aside)?.focus();
		});
	};
	/** 检查器里按 Esc：焦点回到选中的节点上；选中的是注释框时回到画布区域（再用方向键浏览节点）。 */
	const focusCanvasNode = () => {
		const id = soleNode(shownSelection);
		if (id) cardOf(id)?.focus();
		else if (shownSelection.kind === "annotation") {
			document.querySelector<HTMLElement>("[data-canvas-region]")?.focus();
		}
	};

	// 顶部控件在壳层顶栏的插槽里（portal）；还没挂上（首帧）时不渲染。
	const topControls = (
		<>
			<EditorTopLeft
				orchestration={orchestration}
				version={readyRun && running ? readyRun.run.orchestration_version : versioning.base.version}
				mode={mode}
				runState={<RunStateBadge state={runState} />}
			/>
			{running ? (
				<RunTopRight run={readyRun?.run} mode={mode} onMode={setMode} />
			) : (
				<EditorTopRight
					orchestration={orchestration}
					doc={doc}
					versioning={versioning}
					onSave={save}
					onRun={() => setTriggering(true)}
					onReload={onReload}
					mode={mode}
					onMode={setMode}
					readOnly={readOnly}
					fieldErrors={shownErrors.length}
					warnings={warnings.length}
					validating={packages.isPending || agents.isPending}
					inspectorOpen={inspectorOpen}
					onShowChecks={() => {
						setSelection(NO_SELECTION);
						setInspectorOpen(true);
					}}
				/>
			)}
		</>
	);

	return (
		<FieldDraftsProvider value={drafts.value}>
			<CanvasWidthContext.Provider value={wellWidth}>
				<div ref={setWell} className="absolute inset-0 overflow-hidden bg-surface-inset">
					{topbar && createPortal(topControls, topbar)}
					{!running && (
						<div className="absolute top-3 left-3 z-10 flex max-w-[560px] flex-col gap-2">
							<RemovedNodesBanner doc={doc} onLocate={locate} />
							<DraftBanner
								orchestration={orchestration}
								doc={doc}
								versioning={versioning}
								onReload={onReload}
							/>
						</div>
					)}
					<FlowCanvas
						label={`编排画布：${untrustedPlain(orchestration.name)}`}
						editable={editing}
						tidied={tidied}
						nodes={shownNodes}
						edges={shownEdges}
						annotations={shownAnnotations}
						info={running ? runInfo : info}
						{...(running ? decorations : {})}
						{...(running ? runMotion : {})}
						selection={shownSelection}
						onSelect={setSelection}
						onNodesChange={
							editing ? history.onNodesChange : running ? runFlow?.onNodesChange : undefined
						}
						onEdgesChange={editing ? history.onEdgesChange : undefined}
						onConnect={editing ? onConnect : undefined}
						onConnectEnd={editing ? onConnectEnd : undefined}
						isValidConnection={isValidConnection}
						wellWidth={wellWidth}
						insets={{
							top: TOP_GROUP_SPACE,
							right: inspectorSpace,
							bottom: 0,
							left: outlineSpace,
						}}
						onEnter={focusInspector}
						inspector={{ open: inspectorOpen, onToggle: () => setInspectorOpen((o) => !o) }}
						outline={{ open: outlineOpen, onToggle: () => setOutlineOpen((o) => !o) }}
						onDeleteNodes={editing ? deleteNodes : undefined}
						annotationEdit={editing ? annotationEdit : undefined}
						menu={(target) => (
							<EditorMenu
								target={target}
								outputsOf={(node) =>
									running && readyRun?.doc
										? declaredOutputs(readyRun.doc, node as StoredNode, runMenuTypes)
										: declaredOutputs(doc, node as StoredNode, menuTypes)
								}
								edit={
									editing
										? {
												doc,
												canUndo: history.canUndo,
												canRedo: history.canRedo,
												applyEdit,
												deleteNodes,
												tidy,
												undo: history.undo,
												redo: history.redo,
												annotations: (nodeId) => ({
													annotations: meta.annotations,
													onJoin: (id) =>
														changeAnnotations((list) =>
															updateAnnotation(list, id, (a) => withNode(a, nodeId)),
														),
													onLeave: (id) =>
														changeAnnotations((list) => leaveAnnotation(list, id, nodeId)),
												}),
											}
										: undefined
								}
							/>
						)}
						dockStart={
							editing ? (
								<AddNodeMenu
									request={adding}
									groups={groups}
									subflowNameProblem={(name) => newSubflowNameProblem(name, doc)}
									onOpenChange={(open) => (open ? openAddMenu() : setAdding(null))}
									onPick={pickNode}
								/>
							) : undefined
						}
						dockTools={editing ? <EditorDockTools history={history} onTidy={tidy} /> : undefined}
					>
						{outlineOpen && (
							<OutlinePanel
								outline={outline}
								query={outlineQuery}
								onQuery={setOutlineQuery}
								selected={{
									nodes: shownSelection.kind === "nodes" ? shownSelection.ids : [],
									annotation: selectedAnnotation(shownSelection),
								}}
								onLocateNode={locate}
								onLocateAnnotation={locateAnnotationBox}
								onCollapse={() => setOutlineOpen(false)}
							/>
						)}
						{inspectorOpen && running && (
							<RunStateInspector
								ref={inspectorRef}
								state={runState}
								selection={shownSelection}
								nodeOf={nodeOf}
								info={runInfo}
								saved={versioning.base.document}
								onCollapse={() => setInspectorOpen(false)}
								onEscape={focusCanvasNode}
							/>
						)}
						{inspectorOpen && !running && (
							<Inspector
								ref={inspectorRef}
								selection={shownSelection}
								nodeOf={nodeOf}
								context={context}
								onCollapse={() => setInspectorOpen(false)}
								onEscape={focusCanvasNode}
								initialScenarioTab={initialSettings}
								readOnly={readOnly}
								onRun={() => setTriggering(true)}
							/>
						)}
					</FlowCanvas>
					<RunDrawer
						open={triggering}
						onOpenChange={setTriggering}
						orchestrationId={orchestration.id}
						name={orchestration.name}
						description={orchestration.description}
						dirty={versioning.dirty || hasDraft(orchestration.id)}
						baseVersion={versioning.base.version}
						onLocate={locate}
						container={well}
						availableWidth={wellWidth}
					/>
				</div>
			</CanvasWidthContext.Provider>
		</FieldDraftsProvider>
	);
}
