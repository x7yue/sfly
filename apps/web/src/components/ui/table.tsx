import type * as React from "react";
import { cn } from "#/lib/cn";

/**
 * 表格（SPEC 5.6）。表头吸在最近的滚动区顶端（列表页是外壳的主区域），往下翻也看得到列名。
 * 行高 46 舒适（默认）/ 38 紧凑（`density="compact"`），行线 1px border，末行不画；悬浮行 `hover`，选中行 `selection` + 左侧 2px accent 竖条（`selected-row`）。
 * 容器是 `surface` · r-xl 14 · 1px border · clip（见 `Panel` / `TableCard`）。
 *
 * - `scroll`：默认 "none"，表格不包滚动容器（包了的话表头只会吸在这个容器里，等于不吸）；
 *   可能比容器宽的内容表格（文档里的表）传 "x"，横向滚动，表头不吸顶。
 * - 列宽（`TableHead` / `TableCell` 的 `width`，DataTable 写在列的 `meta.width`）：
 *   "fit" 按内容收紧、不折行（编号、状态、版本、时间、耗时、操作）；"grow" 吃掉剩下的宽度，
 *   内容放不下时单行截断（场景名、说明、错误信息，每张表只给一列）。都不写时按浏览器的自动布局。
 *   包名@版本、地址这类等宽标识符不在连字符处折行：放在 "fit" 列，或在 "grow" 列里用 `Truncate`。
 */
type TableScroll = "none" | "x";

/** 行密度（SPEC 5.6）：舒适 46 / 紧凑 38；`auto` 不定行高、按内容撑开（虚拟化列表这类每行高度由自己算的表格用，行高写死会和虚拟化的估算对不上）。 */
type TableDensity = "comfortable" | "compact" | "auto";

function Table({
	className,
	scroll = "none",
	...props
}: React.ComponentProps<"table"> & { scroll?: TableScroll }) {
	const table = (
		<table
			data-slot="table"
			className={cn("w-full border-collapse text-body", className)}
			{...props}
		/>
	);
	if (scroll === "none") return table;
	return (
		<div data-slot="table-container" className="relative w-full overflow-x-auto">
			{table}
		</div>
	);
}

/** 列宽的角色（见 Table 的说明）。 */
export type ColumnWidth = "fit" | "grow";

export const COLUMN_WIDTH: Record<ColumnWidth, string> = {
	fit: "w-px whitespace-nowrap",
	grow: "w-full max-w-0",
};

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
	return (
		<thead
			data-slot="table-header"
			// 表头行不受 TableRow 的行高（舒适 46 / 紧凑 38）约束：表头高 36（SPEC 5.6）由 TableHead 自己的 h-9 定。
			// 选择器 `.x tr` 比 TableRow 的 `h-11.5` 多一个元素，优先级高，和类名的先后无关。
			className={cn("[&_tr]:h-auto [&_tr]:border-0 [&_tr]:hover:bg-transparent", className)}
			{...props}
		/>
	);
}

/** 行进入视野时（J / K 移过去）让开吸顶表头的高度。 */
function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
	return (
		<tbody
			data-slot="table-body"
			className={cn("[&>tr]:scroll-mt-9 [&_tr:last-child]:border-0", className)}
			{...props}
		/>
	);
}

function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
	return (
		<tfoot
			data-slot="table-footer"
			className={cn("border-t border-border [&>tr]:last:border-b-0", className)}
			{...props}
		/>
	);
}

/** 表格行；`density="compact"` 时行高 38（默认 46），`density="auto"` 不限行高、由内容撑开。 */
function TableRow({
	className,
	density = "comfortable",
	...props
}: React.ComponentProps<"tr"> & { density?: TableDensity }) {
	return (
		<tr
			data-slot="table-row"
			data-density={density}
			className={cn(
				"border-b border-border transition-colors hover:bg-accent data-[state=selected]:selected-row",
				density === "auto" ? undefined : density === "compact" ? "h-9.5" : "h-11.5",
				className,
			)}
			{...props}
		/>
	);
}

/**
 * 表头单元格：吸顶，高 36（meta 13/18 fg-2，无 500，左右 16）。
 * 分隔线画成单元格自己的内阴影——合并边框的表格里，边框属于表格网格，不跟着吸顶的单元格走。
 * 内阴影是描线不是投影档位（阴影档位只限投影），写在任意值里。
 */
function TableHead({
	className,
	width,
	...props
}: React.ComponentProps<"th"> & { width?: ColumnWidth | undefined }) {
	return (
		<th
			data-slot="table-head"
			className={cn(
				"sticky top-0 z-1 h-9 bg-card px-4 py-0 text-left align-middle text-meta font-normal whitespace-nowrap text-ink-subtle shadow-[inset_0_-1px_0_var(--border)] forced-colors:border-b",
				width && COLUMN_WIDTH[width],
				className,
			)}
			{...props}
		/>
	);
}

/** 数据单元格：左右 16；行高由所在的 TableRow 的 density 决定（舒适 46 / 紧凑 38）。 */
function TableCell({
	className,
	width,
	...props
}: React.ComponentProps<"td"> & { width?: ColumnWidth | undefined }) {
	return (
		<td
			data-slot="table-cell"
			className={cn("px-4 py-0 align-middle", width && COLUMN_WIDTH[width], className)}
			{...props}
		/>
	);
}

function TableCaption({ className, ...props }: React.ComponentProps<"caption">) {
	return (
		<caption
			data-slot="table-caption"
			className={cn("mt-3 text-caption text-muted-foreground", className)}
			{...props}
		/>
	);
}

export { Table, TableHeader, TableBody, TableFooter, TableHead, TableRow, TableCell, TableCaption };
