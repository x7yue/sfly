import { FlagIcon } from "lucide-react";
import { useMemo } from "react";
import { STATUS } from "#/components/status";
import { UntrustedText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { NODE_ACTIONS, TERM } from "#/lib/copy";
import { formatClock, formatClockMs, formatDuration, formatInteger } from "#/lib/format";
import {
	fixed,
	type TextPart,
	untrusted,
	untrustedPartsPlain,
	untrustedPlain,
} from "#/lib/untrusted-text";
import {
	type BandRun,
	layoutTracks,
	type PreparedTracks,
	partlyImputed,
	shownTracks,
	type TrackId,
	type TrackItem,
	type TrackLayout,
	type TrackOverview,
	type TrackTick,
	type TrackView,
} from "./action-tracks";
import type { NodeRef } from "./node-ref";
import { NODE_ROW_HEIGHT } from "./timeline-model";

/** 轨道的名字（标签列）和图例。 */
const TRACK_LABEL: Record<TrackId, string> = { top: TERM.action, child: `子${TERM.action}` };
const FAILED = `失败的${TERM.action}`;
const RARE = `少见的${TERM.action}`;
/** 轨道只是概览，逐个查看看底部面板「动作」页签里的表：可访问名称和没读到明细的说明共用这一句。 */
const SEE_TABLE = `逐个查看见下方${TERM.action}表`;
/**
 * 没读到的明细：时间线只读每次尝试最新的一页（和失败的、少见的），更早的只知道个数。放大以后按窗口读过的时段读到了，
 * 剩下的这些只知道个数、按平均画（#379）。
 */
const UNREAD = `这段只读到了个数，没有读到明细，实际分布不知道（按个数平均画）；${SEE_TABLE}`;
/** 同一段里读到的和没读到的混着：实心的档位画出来，叠点状，看着和完整读到的不一样（#1295）。 */
const UNREAD_PART = `这段有一部分只读到了个数，那部分没有明细、实际分布不知道（按个数平均画）；${SEE_TABLE}`;
/** 可访问名称、图例里说的「只读到个数」，和悬停提示里的「实际分布不知道」是同一件事。 */
const UNREAD_SHORT = "实际分布不知道";

/** 只计数的段：浅斜纹，45°（排队段的灰色斜纹是 135°，在节点行上）。 */
const HATCH =
	"border border-border bg-[repeating-linear-gradient(45deg,var(--border-strong)_0_1px,transparent_1px_4px)]";
const BAND_LEVEL: Record<BandRun["level"], string> = {
	1: "bg-border-strong/45",
	2: "bg-border-strong/70",
	3: "bg-border-strong",
};
/**
 * 只有平均数据的密度带：点状加虚线边，和实心的三档、45° 的只计数都分得开——这一段实际分布不知道（#379）。
 */
const BAND_UNREAD =
	"border border-dashed border-border-strong/70 bg-border-strong/10 bg-[radial-gradient(var(--border-strong)_0.9px,transparent_0.9px)] [background-size:4px_4px]";
/**
 * 读到的和平均出来的混在同一段：照样按三档实心，再叠上点状（点是底色，实心里挖出来），和完整的实心、整段点状都分得开（#1295）。
 */
const BAND_PART =
	"bg-[radial-gradient(var(--background)_0.9px,transparent_0.9px)] [background-size:4px_4px]";
/**
 * 一条条画出来的动作：已结束的中性灰，进行中、失败的按状态表（执行中是淡底加 running 描边）。高度都一样，
 * 不按状态分高低（docs/DESIGN-SYSTEM.md §6.1「动作轨道」）。
 */
const BAR_STATE = {
	ended: "bg-border-strong",
	running: STATUS.running.area.box,
	failed: STATUS.danger.area.box,
} as const;
/** 能显示名称的最小宽度（像素）。 */
const LABEL_PX = 72;

/**
 * 有动作的节点下面的轨道：「动作」是最外层的，「子动作」是里面的，只在有嵌套的动作时画（`shownTracks`）。轨道是一张图，
 * 可访问名称概括它画了什么，逐个查看用底部面板的「动作」页签。点轨道和点节点行一样选中节点（Rows 按坐标找 `data-segment`）。
 */
export function ActionTracks({
	prepared,
	view,
	node,
	name,
	indent,
}: {
	prepared: PreparedTracks;
	/** 看的范围、现在、轨道区域的像素宽度。 */
	view: TrackView;
	node: NodeRef;
	/** 节点的名字（读屏名称里用）。 */
	/** 节点：「显示名称（节点 ID）」（分段，成员写的各自一段）。 */
	name: TextPart[];
	indent: number;
}) {
	const layout = useMemo(() => layoutTracks(prepared, view), [prepared, view]);
	const mixed = partlyImputed(shownTracks(prepared).map((id) => layout[id]));
	return (
		<div
			role="img"
			aria-label={untrustedPartsPlain(tracksLabel(name, prepared.overview, mixed))}
			data-action-tracks={node.nodeId}
		>
			{shownTracks(prepared).map((id) => (
				<div
					key={id}
					data-track={id}
					className="grid items-center border-b border-foreground/3"
					style={{ height: NODE_ROW_HEIGHT, gridTemplateColumns: "var(--label-w) 1fr" }}
				>
					<span
						className="truncate pr-2.5 text-meta whitespace-nowrap text-muted-foreground"
						style={{ paddingLeft: (id === "top" ? 44 : 52) + indent }}
					>
						{id === "child" && "└ "}
						{TRACK_LABEL[id]}
					</span>
					<div
						data-viz
						data-segment="action"
						data-chain={node.chainInstanceId}
						data-node={node.nodeId}
						className="relative mr-3.5 h-full cursor-pointer"
					>
						<Track layout={layout[id]} width={view.width} />
					</div>
				</div>
			))}
		</div>
	);
}

const pct = (f: number) => `${f * 100}%`;
/** 从 `from` 到 `to`（范围里的比例）的位置和宽度。 */
const place = (from: number, to: number) => ({
	left: pct(from),
	width: pct(Math.max(0, to - from)),
});

function Track({ layout, width }: { layout: TrackLayout; width: number }) {
	return (
		<>
			{layout.countOnly.map((s) => (
				<i
					key={`c${s.from}`}
					data-count-only
					className={cn("absolute top-2 h-2.5 rounded-sm", HATCH)}
					style={place(s.from, s.to)}
				/>
			))}
			{layout.band.map((r) => (
				<i
					key={`b${r.from}`}
					data-band={r.level}
					data-unread={r.imputed === "none" ? undefined : r.imputed}
					title={r.imputed === "all" ? UNREAD : r.imputed === "part" ? UNREAD_PART : undefined}
					className={cn(
						"absolute top-2 h-2.5 rounded-sm",
						r.imputed === "all"
							? BAND_UNREAD
							: r.imputed === "part"
								? cn(BAND_LEVEL[r.level], BAND_PART)
								: BAND_LEVEL[r.level],
					)}
					style={place(r.from, r.to)}
				/>
			))}
			{layout.bars.map((b) => (
				<span
					key={b.item.key}
					data-track-item={b.item.key}
					title={itemTitle(b.item)}
					className={cn(
						// 14px 高：执行中的描边里面还放得下 12px 的名称。
						"absolute top-1.5 h-3.5 overflow-hidden rounded-sm",
						BAR_STATE[b.state],
					)}
					style={place(b.from, b.to)}
				>
					{(b.to - b.from) * width >= LABEL_PX && (
						<span className="block truncate px-1.5 text-caption/3 text-foreground">
							<UntrustedText text={b.item.name} />
						</span>
					)}
				</span>
			))}
			{layout.ticks.map((t) => (
				<i
					key={t.item.key}
					data-track-item={t.item.key}
					data-tone={t.tone}
					title={itemTitle(t.item)}
					className={cn("absolute", TICK[t.tone], t.marker && "-translate-x-1/2")}
					style={t.marker ? { left: pct(t.from) } : place(t.from, t.to)}
				/>
			))}
			{layout.flags.map((f) => (
				<FlagIcon
					key={f.item.key}
					data-track-item={f.item.key}
					aria-hidden
					className="absolute top-1.5 size-3 -translate-x-0.5 text-foreground"
					style={{ left: pct(f.at) }}
				>
					<title>{itemTitle(f.item)}</title>
				</FlagIcon>
			))}
		</>
	);
}

/** 短线：单独的短动作按它的长度画（至少 1.5px），失败的、少见的是比密度带高的竖线。 */
const TICK: Record<TrackTick["tone"], string> = {
	plain: "top-2 h-2.5 min-w-[1.5px] bg-border-strong",
	running: cn("top-2 h-2.5 min-w-[1.5px]", STATUS.running.area.box),
	failed: cn("top-1.25 h-4 min-w-0.5 bg-current", STATUS.danger.tone),
	rare: "top-1.5 h-3.5 min-w-0.75 bg-foreground",
};

/** 悬停提示：「下单 · 09:12:47.031 · 12ms · 失败」。`title` 和 SVG 的 `<title>` 都是纯文字：动作的名称先过 `untrustedPlain`。 */
function itemTitle(item: TrackItem): string {
	const parts = [untrustedPlain(item.name), formatClockMs(item.start)];
	if (item.kind === "mark") return [...parts, TERM.mark].join(" · ");
	if (item.end === null) return [...parts, NODE_ACTIONS.results.running].join(" · ");
	const result = item.result ? NODE_ACTIONS.results[item.result] : NODE_ACTIONS.results.success;
	return [...parts, formatDuration(item.end - item.start), result].join(" · ");
}

const quoted = (names: readonly string[], most: number) =>
	names
		.slice(0, most)
		.map((n) => `「${untrustedPlain(n)}」`)
		.join("") + (names.length > most ? ` 等 ${names.length} 种` : "");

/**
 * 轨道的可访问名称：「verify 的动作轨道：正在做「保持 4 小时」；「下单」从 08:00:10 起只计数；6 个失败的动作；
 * 少见的动作「风控检查」；1 个标记；有的时段只读到了个数，实际分布不知道。逐个查看见下方动作表」。
 * 前面几项和看的范围无关；最后一句「有一部分只读到了个数」只在当前范围里画出了混合的段时才说（#1295）。
 */
function tracksLabel(name: TextPart[], o: TrackOverview, mixed: boolean): TextPart[] {
	const parts: string[] = [];
	if (o.running.length > 0) parts.push(`${NODE_ACTIONS.doing}${quoted(o.running, 3)}`);
	for (const c of o.countOnly.slice(0, 3)) {
		parts.push(
			`「${untrustedPlain(c.name)}」从 ${formatClock(c.from)} 起${NODE_ACTIONS.countOnly}`,
		);
	}
	if (o.failed > 0) parts.push(`${formatInteger(o.failed)} 个${FAILED}`);
	if (o.rare.length > 0) parts.push(`${RARE}${quoted(o.rare, 5)}`);
	if (o.marks > 0) parts.push(`${formatInteger(o.marks)} 个${TERM.mark}`);
	// 有的时段只有个数、没有明细：说清楚那里的实际分布不知道（#379）。
	if (o.unread) parts.push(`有的时段只读到了个数，${UNREAD_SHORT}`);
	// 画出来的段里读到的和平均出来的混着：和完整读到的一样实心，要单独说（#1295）。
	if (mixed) parts.push(`有的时段有一部分只读到了个数，那部分${UNREAD_SHORT}`);
	const body =
		parts.length > 0 ? parts.join("；") : `共 ${formatInteger(o.actions)} 个${TERM.action}`;
	// 动作名（节点写的）上面已经各自写成纯文字；节点名是成员写的，各自一段。
	return [...name, fixed` 的动作轨道：`, untrusted(body), fixed`。`, untrusted(SEE_TABLE)];
}

/**
 * 时间线图例里动作轨道的几项（有动作的节点时才出现）：只列 `tracks`（读到的各节点的轨道）里出现了的种类（#809），
 * 依据是可访问名称用的那份概括（{@link TrackOverview}）。
 */
export function ActionLegend({ tracks }: { tracks: readonly PreparedTracks[] }) {
	const has = (pick: (o: TrackOverview) => boolean) => tracks.some((t) => pick(t.overview));
	const items: [string, React.ReactNode, boolean][] = [
		[
			TERM.action,
			<b key="a" className="inline-block h-2 w-3.5 rounded-sm bg-border-strong" />,
			has((o) => o.actions > 0),
		],
		[
			NODE_ACTIONS.countOnly,
			<b key="c" className={cn("inline-block h-2.5 w-3.5 rounded-sm", HATCH)} />,
			has((o) => o.countOnly.length > 0),
		],
		[
			UNREAD_SHORT,
			<b key="u" className={cn("inline-block h-2.5 w-3.5 rounded-sm", BAND_UNREAD)} />,
			has((o) => o.unread),
		],
		[
			FAILED,
			<b key="f" className={cn("inline-block h-3 w-0.5 bg-current", STATUS.danger.tone)} />,
			has((o) => o.failed > 0),
		],
		[
			RARE,
			<b key="r" className="inline-block h-3 w-0.75 bg-foreground" />,
			has((o) => o.rare.length > 0),
		],
		[TERM.mark, <FlagIcon key="m" className="size-3 text-foreground" />, has((o) => o.marks > 0)],
	];
	return (
		<>
			{items
				.filter(([, , shown]) => shown)
				.map(([label, swatch]) => (
					<li key={label} className="inline-flex items-center gap-1.25">
						<span aria-hidden className="inline-flex">
							{swatch}
						</span>
						{label}
					</li>
				))}
		</>
	);
}
