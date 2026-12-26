import { cn } from "#/lib/cn";

/**
 * 分页（docs/DESIGN-SYSTEM.md §5）：独立底卡 56 高（card + border + r-lg 16），与表格间距 16（调用方 mt-4）；
 * 左「共 128 条运行 · 每页 20 条」或「每页 10 条 · 第 1–10 条」meta muted-foreground（13/20）；
 * 右按钮 32 高（h-8）r-md 8：上一页 / 下一页 72×32（h-8 w-18，secondary + border，字 ink-subtle 12）；页码 32×32（w-8，mono 12）；
 * 当前页 --primary 实底 + --primary-foreground 500；省略号 muted-foreground；禁用页 disabled-bg / disabled-fg。
 */
export interface PaginationProps {
	page: number;
	pageSize: number;
	total: number;
	onChange: (page: number) => void;
	/** 他处已写出「共 N 条」时用「每页 M 条 · 第 a–b 条」的格式；runs 是运行记录页的「共 N 条运行 · 每页 M 条 · 第 a–b 条」。 */
	summary?: "total" | "range" | "runs";
	className?: string;
}

const ELLIPSIS = "…" as const;
export type PaginationItem = number | typeof ELLIPSIS;

/** 页码列表：首尾页常驻，当前页左右各 1 页，其余用省略号收起（7 页以内全列出）。 */
export function paginationItems(page: number, pageCount: number): PaginationItem[] {
	if (pageCount <= 0) return [];
	if (pageCount <= 7) return Array.from({ length: pageCount }, (_, i) => i + 1);
	const pages = new Set([1, pageCount, page - 1, page, page + 1]);
	if (page <= 3) {
		for (const p of [2, 3, 4]) pages.add(p);
	}
	if (page >= pageCount - 2) {
		for (const p of [pageCount - 3, pageCount - 2, pageCount - 1]) pages.add(p);
	}
	const sorted = [...pages].filter((p) => p >= 1 && p <= pageCount).sort((a, b) => a - b);
	const out: PaginationItem[] = [];
	for (let i = 0; i < sorted.length; i++) {
		const cur = sorted[i] as number;
		if (i > 0) {
			const prev = sorted[i - 1] as number;
			if (cur - prev === 2) out.push(prev + 1);
			else if (cur - prev > 2) out.push(ELLIPSIS);
		}
		out.push(cur);
	}
	return out;
}

export function paginationSummary(
	page: number,
	pageSize: number,
	total: number,
	summary: "total" | "range" | "runs" = "total",
): string {
	if (summary === "runs") {
		if (total === 0) return `共 0 条运行 · 每页 ${pageSize} 条`;
		const from = (page - 1) * pageSize + 1;
		const to = Math.min(total, page * pageSize);
		return `共 ${total} 条运行 · 每页 ${pageSize} 条 · 第 ${from}–${to} 条`;
	}
	if (summary === "range") {
		if (total === 0) return `每页 ${pageSize} 条 · 第 0–0 条`;
		const from = (page - 1) * pageSize + 1;
		const to = Math.min(total, page * pageSize);
		return `每页 ${pageSize} 条 · 第 ${from}–${to} 条`;
	}
	return `共 ${total} 条 · 每页 ${pageSize} 条`;
}

const BTN =
	"inline-flex h-8 cursor-pointer items-center justify-center rounded-md border border-border bg-secondary font-mono text-mono-sm text-ink-subtle transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:border-border disabled:bg-disabled-bg disabled:text-disabled-fg disabled:hover:bg-disabled-bg";

export function Pagination({
	page,
	pageSize,
	total,
	onChange,
	summary = "total",
	className,
}: PaginationProps) {
	const pageCount = Math.max(1, Math.ceil(total / pageSize));
	const items = paginationItems(page, pageCount);
	return (
		<nav
			data-slot="pagination"
			aria-label="分页"
			className={cn(
				"flex h-14 items-center justify-between gap-4 rounded-lg border border-border bg-card pr-3 pl-4",
				className,
			)}
		>
			<span className="text-meta text-muted-foreground">
				{paginationSummary(page, pageSize, total, summary)}
			</span>
			<div className="flex items-center gap-1">
				<button
					type="button"
					className={cn(BTN, "w-18 font-sans text-caption")}
					disabled={page <= 1}
					onClick={() => onChange(page - 1)}
				>
					上一页
				</button>
				{items.map((it, i) =>
					it === ELLIPSIS ? (
						// biome-ignore lint/suspicious/noArrayIndexKey: 省略号没有标识
						<span key={`e${i}`} aria-hidden="true" className="px-1 text-meta text-muted-foreground">
							{ELLIPSIS}
						</span>
					) : (
						<button
							key={it}
							type="button"
							aria-current={it === page ? "page" : undefined}
							className={cn(
								BTN,
								"w-8",
								it === page &&
									"border-primary bg-primary font-medium text-primary-foreground hover:bg-primary/85 hover:text-primary-foreground",
							)}
							onClick={() => onChange(it)}
						>
							{it}
						</button>
					),
				)}
				<button
					type="button"
					className={cn(BTN, "w-18 font-sans text-caption")}
					disabled={page >= pageCount}
					onClick={() => onChange(page + 1)}
				>
					下一页
				</button>
			</div>
		</nav>
	);
}
