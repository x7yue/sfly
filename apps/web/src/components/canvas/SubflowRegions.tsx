import {
	type LayoutDocument,
	REGION_PADDING,
	type SubflowRegion,
	subflowRegions,
} from "@sfly/orchestration";
import { useStore, ViewportPortal } from "@xyflow/react";
import { useMemo } from "react";
import { UntrustedText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { subflowLabel } from "#/lib/copy";
import { untrustedPlain } from "#/lib/untrusted-text";
import { Button } from "@/components/ui/button";
import { useFlowCanvas } from "./context";
import type { SfEdge, SfNode } from "./flow";
import { ZOOM_TEXT_12 } from "./zoom-text";

interface Region extends SubflowRegion {
	/** 子流程名称（subflowLabel）。 */
	name: string;
}

/** 每个子流程的区域（@sfly/orchestration 的 subflowRegions），带上名称。 */
function namedRegions(layout: LayoutDocument, nodes: SfNode[]): Region[] {
	const byId = new Map(nodes.map((n) => [n.id, n.data.node]));
	return subflowRegions(layout).flatMap((r) => {
		const entry = byId.get(r.entry);
		if (entry?.kind !== "subflow_entry") return [];
		return [{ ...r, name: subflowLabel(entry) }];
	});
}

/** 标题栏左右各留 12px（`left-3 right-3`，框的内边距 12）。 */
const HEADER_INSET = 12;
/** 卡片上边线外的标签（NodeCard）：行高 1.4、1px 描边、底边压在卡片上边线里 1px（`bottom-[calc(100%-1px)]`）。 */
const TAG_LEADING = 1.4;
const TAG_BORDER = 1;
const TAG_OVERLAP = 1;
/** 标题行右边的运行状态和标签之间至少留的屏幕距离（e2e subflow-region-tags 的 MIN_GAP）。 */
const TAG_MIN_GAP = 4;

/**
 * 子流程区域（docs/design/iris/M4-spec/pages-core.md 的第 2.1 节）：568×372 起（@sfly/orchestration 的 subflowRegions 算好），surface 底、r-3xl 18、
 * 1px border、卡片阴影加内高光。标题栏 44 高，在框内顶边：flow 图标 + 「子流程」+ 名称 14/22 500 + 节点数 12/16 fg-3，
 * 右侧是 kind 标签「异步调度」（raised + border + r-xs）；运行状态下右侧换成 FlowCanvas 的 regionMeta（#41），
 * 内容收缩到截断。画在节点和连线下面。给了 `onSelect` 时（可编辑的画布）标题可以点，点了选中子流程链上的全部节点。
 */
export function SubflowRegions({
	layout,
	nodes,
	onSelect,
}: {
	/** 画布上的节点和连线（flow.ts 的 layoutOf）。 */
	layout: LayoutDocument;
	nodes: SfNode[];
	edges: SfEdge[];
	onSelect?: (ids: readonly string[]) => void;
}) {
	const { regionMeta, decorateNode, grounds } = useFlowCanvas();
	const regions = useMemo(() => namedRegions(layout, nodes), [layout, nodes]);
	const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n.data.node])), [nodes]);
	/** 区域里有挂着站外一行（NodeCard）的站：执行中、失败或等待中。 */
	const watched = (r: Region) =>
		r.members.some((id) => {
			const node = byId.get(id);
			return node !== undefined && decorateNode?.(id, node)?.overview !== undefined;
		});
	// 用 JS 算而不是容器查询：标题栏的字号随缩放变，Chromium 不会因为容器的字号变了重新计算依赖 em 的容器查询。
	const zoom = useStore((s) => s.transform[2]);
	const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
	const fontPx = Math.max(0.75 * rem, (0.75 * rem) / zoom);
	// 标题行行高取 1（leading-none）：字形在 h-12（3rem）高的标题栏里垂直居中，行盒不再按 22/14 撑高。
	// 标题栏的实际高度是 h-12 = 3rem（不是布局里给标签留位用的 SUBFLOW_BOX.header = 44），
	// 让位公式必须按 3rem 的盒高算，否则少让 2 世界像素：缩放到标签刚可见的一档（如 0.74）时
	// 屏幕间隙只有 4.5 − 2×zoom ≈ 3.01px，低于 TAG_MIN_GAP。
	// 卡片上的标签缩小时字号有下限（屏幕 12px），世界高度按 1/zoom 变高，会顶到居中的标题行：
	// 缩小时把标题行往上让出 TAG_MIN_GAP 的屏幕距离，另留 0.5px 余量给浏览器按 1/64px 取整字号和坐标；
	// 缩放够大时不让。标题行右侧的容器是 flex（高度 = 行内状态的高度 = fontPx），行盒不会再按基线多撑高。
	const tagTop = REGION_PADDING.top + TAG_OVERLAP - (TAG_LEADING * fontPx + 2 * TAG_BORDER);
	const headerBottom = 1.5 * rem + fontPx / 2;
	const nudge = Math.max(0, headerBottom - tagTop + (TAG_MIN_GAP + 0.5) / zoom);
	return (
		<ViewportPortal>
			{regions.map((r) => {
				const custom = regionMeta?.(r.entry);
				// 区域画在注释框的底板上时（框住了这个子流程），标题行的说明换成底板上的次要文字色：fg-3 在
				// 「底板加区域的淡紫」上只有约 3.6:1。
				const box = grounds.get(r.entry)?.color;
				const framed = box !== undefined && box !== "canvas" ? box : undefined;
				// 说明「N 个节点」约 4em，加上 gap 与名字至少留的宽度按 14em 估；24em 在检查器默认宽 400 时会把 568 宽的框误判成放不下。
				const fits = r.box.w - 2 * HEADER_INSET >= 14 * fontPx;
				const meta = custom ?? (fits ? `${r.members.length} 个节点` : null);
				return (
					<section
						key={r.entry}
						aria-label={`子流程 ${untrustedPlain(r.name)}`}
						data-annotation-color={framed}
						className="pointer-events-none absolute -z-10 rounded-2xl border border-border bg-card shadow-card"
						style={{ left: r.box.x, top: r.box.y, width: r.box.w, height: r.box.h }}
					>
						{/* 内高光（docs/design/iris/M4-spec/pages-core.md 的第 2.1 节「阴影 shadow-card + 内高光」）：阴影档位只许用 6 档工具类，内高光单独画一条 hairline。 */}
						<span
							aria-hidden="true"
							className="pointer-events-none absolute inset-px rounded-2xl border-t border-border"
						/>
						<div
							className={cn(
								"absolute top-0 right-3 left-3 flex h-12 items-center gap-2 whitespace-nowrap text-foreground",
								ZOOM_TEXT_12,
								"leading-none",
							)}
							style={nudge > 0 ? { paddingBottom: nudge * 2 } : undefined}
						>
							{onSelect ? (
								// 不进 Tab 顺序：画布只有画布区域一个停靠点（键盘用方向键浏览节点）。
								<Button
									variant="ghost"
									size="icon"
									tabIndex={-1}
									aria-label={`选中子流程 ${untrustedPlain(r.name)} 的全部节点`}
									className="pointer-events-auto h-auto w-auto min-w-0 gap-2 rounded-md border-transparent px-0 py-0 font-normal text-inherit"
									onClick={() => onSelect(r.members)}
								>
									<RegionTitle name={r.name} />
								</Button>
							) : (
								<RegionTitle name={r.name} />
							)}
							{meta && (
								<span
									className={cn(
										"pointer-events-auto ml-auto flex min-w-0 shrink-100 items-center truncate",
										framed ? "text-canvas-annotation-fg-2" : "text-muted-foreground",
										// 看全图时，区域里要盯的站自己挂着站外一行（标题加数字或原因），标题行右侧的运行状态和它重复：
										// 藏起来，给上面一个区域伸下来的站外一行让出位置（invisible 保留位置，名字不重新排）。
										custom !== undefined && watched(r) && "in-data-[lod-far=true]:invisible",
									)}
								>
									{meta}
								</span>
							)}
						</div>
					</section>
				);
			})}
		</ViewportPortal>
	);
}

function RegionTitle({ name }: { name: string }) {
	return (
		<>
			<span className="flex-none">子流程</span>
			<span className="min-w-0 truncate font-medium text-foreground">
				<UntrustedText text={name} />
			</span>
		</>
	);
}
