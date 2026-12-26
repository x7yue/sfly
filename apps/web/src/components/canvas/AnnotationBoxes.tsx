import {
	ANNOTATION_NOTE,
	ANNOTATION_PADDING,
	type AnnotationBox,
	type LayoutDocument,
} from "@sfly/orchestration";
import { type Annotation, annotationColor } from "@sfly/schema";
import { type NodeChange, useStore, ViewportPortal } from "@xyflow/react";
import {
	type CSSProperties,
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { NoteGlyph } from "#/components/note-icon";
import { UntrustedText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { untrustedPlain } from "#/lib/untrusted-text";
import { Button } from "@/components/ui/button";
import {
	type BandRect,
	type BandSize,
	noteCardRect,
	placeTitleBands,
	titleBandOffset,
} from "./annotation-bands";
import { type BandDrag, useBandDrag } from "./annotation-drag";
import { AnnotationToolbar } from "./CanvasToolbar";
import type { AnnotationEdit } from "./context";
import type { SfNode } from "./flow";
import { NODE_HEIGHT, NODE_WIDTH } from "./geometry";
import { ZOOM_TEXT_12, ZOOM_TEXT_BAND } from "./zoom-text";

/**
 * 注释框（GLOSSARY「注释框」）：比画布亮的底板加一圈淡描边，画在子流程区域和节点下面，后添加的画在上层；
 * 框里三层明暗：备注卡片最亮、底板居中、节点卡片最暗（ADR 0025）。颜色按注释框的 `color`（不写是灰色），
 * 各部分的颜色由 `data-annotation-color` 算出（tokens.css）。标题是框外左上方的同色胶囊（和框里写着标题的
 * 紫色子流程区域分开）；两个框挨得近、缩小视图时标题带会叠在一起，所以按几何往上抬到不压住别人的一行
 * （annotation-bands）；有备注时框里最上方是一张备注卡片，直接显示备注的前两行（缩小视图时一行），全文在检查器里看。
 * 范围由成员算出（@sfly/orchestration 的 annotationBoxes，由画布算好传进来），一个有效成员都没有的不画。
 * 给了 `onSelect` 时（可编辑的画布）点标题或备注卡片选中注释框，给了 `onMove` 时拖动它们整组移动成员（子流程成员的全部节点）。
 * 鼠标在标题或备注卡片上时通过 `onHover` 报告，只读的画布也一样：框身不挡鼠标。
 * 给了 `edit` 时选中的注释框标题后面出现工具条（CanvasToolbar 的 AnnotationToolbar，只有颜色）；标题在检查器里改、
 * 删除也在检查器里（#817、#818）；
 * `dropTarget` 是拖动节点时松手会加入的注释框：底板亮一档，外面一圈虚线。
 */
export function AnnotationBoxes({
	layout,
	boxes,
	selected,
	onSelect,
	onHover,
	onMove,
	edit,
	toolbar = true,
	dropTarget = null,
}: {
	/** 拖动标题时按它找成员现在的位置。 */
	layout: LayoutDocument;
	boxes: readonly AnnotationBox<Annotation>[];
	/** 选中的注释框 ID。 */
	selected: string | null;
	onSelect?: (id: string) => void;
	/** 鼠标移到某个注释框的标题或备注卡片上（ID），或离开它（null）。 */
	onHover?: (id: string | null) => void;
	/** 拖动标题移动成员：和 React Flow 拖动节点一样用位置变化报告，拖动中 `dragging` 为 true，松手时为 false。 */
	onMove?: (changes: NodeChange<SfNode>[]) => void;
	edit?: AnnotationEdit | undefined;
	/** 选中时显示工具条（拖动节点的过程中不显示）。 */
	toolbar?: boolean;
	dropTarget?: string | null;
}) {
	const positions = useMemo(
		() => new Map(layout.nodes.flatMap((n) => (n.position ? [[n.id, n.position] as const] : []))),
		[layout],
	);
	// 节点卡片的位置和大小：标题带抬起来时不能落到卡片底下（注释框画在节点下面，盖住以后标题看不见也点不到）。
	const cards = useMemo(
		(): BandRect[] =>
			layout.nodes.flatMap((n) =>
				n.position
					? [
							{
								left: n.position.x,
								top: n.position.y,
								width: NODE_WIDTH,
								height: n.height ?? NODE_HEIGHT,
							},
						]
					: [],
			),
		[layout],
	);
	// 标题带的尺寸要量出来才知道（字号按缩放变大，宽度跟着变）。ResizeObserver 报每个带的尺寸变化（缩放、改标题），
	// 每次渲染再量一遍（新加进来的框），量到之后按几何给每个标题带挑一行，见 annotation-bands。
	const bandElements = useRef(new Map<string, HTMLElement>());
	const observer = useRef<ResizeObserver | null>(null);
	// 缩放变了要跟着重渲染：标题带的字号跟着 --canvas-zoom（zoom-text），缩放动画的每一帧都要在绘制前
	// 重新量尺寸、重算抬起高度，不能等 ResizeObserver 回调在下一次渲染里补上（那会有一帧标题带叠在一起）。
	useStore((s) => s.transform[2]);
	const [bandSizes, setBandSizes] = useState<ReadonlyMap<string, BandSize>>(() => new Map());
	const measure = useCallback(() => {
		setBandSizes((previous) => {
			const next = new Map<string, BandSize>();
			for (const [id, element] of bandElements.current) {
				next.set(id, { width: element.offsetWidth, height: element.offsetHeight });
			}
			const same =
				next.size === previous.size &&
				[...next].every(([id, size]) => {
					const before = previous.get(id);
					return before?.width === size.width && before.height === size.height;
				});
			return same ? previous : next;
		});
	}, []);
	// 每次都跑：新画出来的标题带要先观察、先量一遍（量到尺寸之前先按第 0 行画，量完这一次渲染就会挪好，不会闪）。
	useLayoutEffect(() => {
		observer.current ??= new ResizeObserver(measure);
		for (const element of bandElements.current.values()) observer.current.observe(element);
		measure();
	});
	useEffect(() => () => observer.current?.disconnect(), []);
	const lifts = useMemo(
		() =>
			placeTitleBands(
				boxes.map(({ annotation, box }) => {
					const frame = { left: box.x, top: box.y, width: box.w, height: box.h };
					return {
						id: annotation.id,
						frame,
						size: bandSizes.get(annotation.id) ?? null,
						note: annotation.note?.trim() ? noteCardRect(frame) : null,
					};
				}),
				cards,
			),
		[boxes, bandSizes, cards],
	);
	// 每个注释框一个固定的 ref 回调：每次渲染都换新的会让 React 每帧把每个带摘下来再挂回去。
	const bandRefs = useRef(new Map<string, (element: HTMLElement | null) => void>());
	const registerBand = (id: string) => {
		const known = bandRefs.current.get(id);
		if (known) return known;
		const ref = (element: HTMLElement | null) => {
			const before = bandElements.current.get(id);
			if (before === element) return;
			if (before) {
				observer.current?.unobserve(before);
				bandElements.current.delete(id);
			}
			if (element) bandElements.current.set(id, element);
			// 框被删掉了：这个固定的回调也一起清掉，下次再出现同一个 id 时重新建（不然这张表只增不减）。
			else bandRefs.current.delete(id);
		};
		bandRefs.current.set(id, ref);
		return ref;
	};
	return (
		<ViewportPortal>
			{boxes.map(({ annotation, box, members }) => {
				const { id } = annotation;
				const lift = lifts.get(id) ?? 0;
				return (
					<section
						key={id}
						data-annotation={id}
						data-annotation-color={annotationColor(annotation)}
						data-selected={selected === id || undefined}
						data-drop-target={dropTarget === id || undefined}
						aria-label={`注释框 ${untrustedPlain(annotation.title)}`}
						className={cn(
							"pointer-events-none absolute -z-20 rounded-xl border border-canvas-annotation-line bg-canvas-annotation-panel data-selected:border-primary data-selected:shadow-[0_0_0_0.5px_var(--primary),0_0_0_5px_var(--focus-halo)]",
							"data-drop-target:bg-canvas-annotation-panel-drop data-drop-target:outline-[1.5px] data-drop-target:outline-offset-4 data-drop-target:outline-primary data-drop-target:outline-dashed",
						)}
						style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
					>
						<Heading
							annotation={annotation}
							width={box.w}
							bottom={titleBandOffset(box.h, lift)}
							lift={lift}
							bandRef={registerBand(id)}
							selected={selected === id}
							onSelect={onSelect && (() => onSelect(id))}
							onHover={onHover}
							drag={onMove && { members, positions, onMove }}
							toolbar={
								edit && toolbar && selected === id ? (
									<AnnotationToolbar annotation={annotation} edit={edit} />
								) : null
							}
						/>
					</section>
				);
			})}
		</ViewportPortal>
	);
}

/** 框外的标题胶囊和框里的备注卡片：一起报告悬停，点它们选中注释框，拖它们整组移动成员。 */
function Heading({
	annotation,
	width,
	bottom,
	lift,
	bandRef,
	selected,
	onSelect,
	onHover,
	drag,
	toolbar,
}: {
	annotation: Annotation;
	width: number;
	bottom: number;
	/** 标题带往上抬了多高（世界像素，0 表示贴着框顶）：只写到 DOM 上供测试断言，摆法见 annotation-bands。 */
	lift: number;
	/** 标题带这个元素交给画布量尺寸（量到才知道它有多宽）。 */
	bandRef: (element: HTMLElement | null) => void;
	selected: boolean;
	onSelect: (() => void) | undefined;
	onHover: ((id: string | null) => void) | undefined;
	drag: BandDrag | undefined;
	/** 标题后面的工具条。 */
	toolbar: ReactNode;
}) {
	const noteId = useId();
	const note = annotation.note?.trim();
	const dragHandlers = useBandDrag(drag);
	const hovered = useRef(false);
	const latestHover = useRef(onHover);
	latestHover.current = onHover;
	// 鼠标停在标题上时它被删掉（撤销了新建、删除了注释框）不会收到 pointerleave：交还悬停，
	// 否则之后同一个注释框回来时会凭空高亮。
	useEffect(
		() => () => {
			if (hovered.current) latestHover.current?.(null);
		},
		[],
	);
	const hover = onHover && {
		onPointerEnter() {
			hovered.current = true;
			onHover(annotation.id);
		},
		onPointerLeave() {
			hovered.current = false;
			onHover(null);
		},
	};
	const selectable = onSelect !== undefined;
	// 能拖动时加 nopan：按在标题或备注卡片上拖动移动成员，不平移画布（抓手工具下不能拖动，照常平移）。
	const handle = cn(
		"pointer-events-auto",
		selectable && (drag ? "nopan cursor-grab active:cursor-grabbing" : "cursor-pointer"),
	);
	const interactive = selectable ? { onClick: onSelect, ...dragHandlers } : {};
	const titleStyle: CSSProperties = { maxWidth: Math.max(width, 240) };
	// 胶囊的留白用 em：缩小视图时字变大，胶囊跟着按比例变大。
	const titleClass = cn(
		"block rounded-full bg-canvas-annotation-chip px-[0.72em] pt-[0.16em] pb-[0.2em] leading-[1.45] font-semibold whitespace-nowrap text-canvas-annotation-chip-fg",
		ZOOM_TEXT_BAND,
		"truncate hover:bg-canvas-annotation-chip-hover data-selected:bg-canvas-annotation-chip-hover data-selected:shadow-[0_0_0_1.5px_var(--primary)]",
		handle,
	);
	return (
		<>
			{/* 标题和工具条排在一行，按底边放在框上方：缩小视图时标题变大往上长，工具条接在标题后面。 */}
			<div className="pointer-events-none absolute left-0 flex items-end gap-2" style={{ bottom }}>
				{selectable ? (
					// 不进 Tab 顺序：画布只有画布区域一个停靠点（和子流程区域的标题一样）。
					<Button
						variant="ghost"
						tabIndex={-1}
						ref={bandRef}
						data-annotation-band=""
						data-annotation-band-lift={lift > 0 ? lift : undefined}
						data-selected={selected || undefined}
						aria-label={`选中注释框 ${untrustedPlain(annotation.title)}`}
						aria-pressed={selected}
						aria-describedby={note ? noteId : undefined}
						className={cn(titleClass, "h-auto border-transparent font-sans")}
						style={titleStyle}
						{...hover}
						{...interactive}
					>
						<UntrustedText text={annotation.title} />
					</Button>
				) : (
					<div
						ref={bandRef}
						data-annotation-band=""
						data-annotation-band-lift={lift > 0 ? lift : undefined}
						aria-describedby={note ? noteId : undefined}
						className={titleClass}
						style={titleStyle}
						{...hover}
					>
						<UntrustedText text={annotation.title} />
					</div>
				)}
				{toolbar}
			</div>
			{note && (
				// 备注卡片：框里最上方，宽和框里的内容对齐，比底板亮、带备注图标，和比底板暗的节点卡片分开。
				// 点它和点标题一样（读屏用的全文由标题的 aria-describedby 引用）。
				<div
					data-annotation-note=""
					aria-hidden
					className={cn(
						"absolute overflow-hidden rounded-lg border border-canvas-annotation-note-line bg-canvas-annotation-note px-3 py-2 text-canvas-annotation-note-fg",
						"in-data-[lod=true]:py-1",
						handle,
					)}
					style={{
						left: ANNOTATION_PADDING.left,
						right: ANNOTATION_PADDING.right,
						top: ANNOTATION_PADDING.top,
						height: ANNOTATION_NOTE.height,
					}}
					{...hover}
					{...interactive}
				>
					<p
						className={cn(
							// 缩小视图时只排一行（字号不变、备注卡片变矮），行高收紧，缩到 30% 也放得下。
							"line-clamp-2 leading-[1.5] whitespace-pre-line wrap-anywhere in-data-[lod=true]:line-clamp-1 in-data-[lod=true]:leading-[1.3]",
							ZOOM_TEXT_12,
						)}
					>
						<NoteGlyph className="mr-[0.45em] inline-block size-[1.1em] align-[-0.2em] text-canvas-annotation-swatch" />
						<UntrustedText text={note} mode="text" />
					</p>
				</div>
			)}
			{note && (
				<span id={noteId} hidden>
					<UntrustedText text={note} mode="text" />
				</span>
			)}
		</>
	);
}
