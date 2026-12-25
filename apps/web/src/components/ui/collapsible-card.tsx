import { useId, useState } from "react";
import { StatusCapsule, type StatusKind } from "#/components/status";
import { cn } from "#/lib/cn";
import { ChevronDownIcon } from "@/components/ui/icon";

/**
 * 折叠卡（docs/DESIGN-SYSTEM.md §5）：收起 48 高（h-12）r-lg 16 · secondary + border · 头 14/20 500 foreground · 左 chev 16（旋转 160ms）· 右侧计数胶囊 24；
 * 展开：头 48 + body（行距 8，底部内边距 12），切换只切 body 不重排面板。
 * 用原生 button + aria-expanded 控制，body 用 grid-rows 0fr→1fr 过渡 200ms（减少动效时 degrade.css 压到 0ms）。
 */
export function CollapsibleCard({
	title,
	count,
	countKind,
	defaultOpen = false,
	children,
	className,
}: {
	title: string;
	/** 右侧计数胶囊里的数字（高 24）。 */
	count?: number;
	/** 计数胶囊的状态色（缺省中性 raised + border + fg-2）。 */
	countKind?: StatusKind;
	defaultOpen?: boolean;
	children: React.ReactNode;
	className?: string;
}) {
	const [open, setOpen] = useState(defaultOpen);
	const id = useId();
	return (
		<section
			data-slot="collapsible-card"
			data-open={open || undefined}
			className={cn(
				"overflow-clip rounded-lg border border-border bg-secondary text-foreground",
				className,
			)}
		>
			<button
				type="button"
				aria-expanded={open}
				aria-controls={id}
				onClick={() => setOpen((o) => !o)}
				className="flex h-12 w-full cursor-pointer items-center gap-2 px-3 text-left text-body font-medium text-foreground"
			>
				<ChevronDownIcon
					aria-hidden="true"
					className={cn(
						"size-4 shrink-0 text-muted-foreground transition-transform duration-(--dur-2)",
						!open && "-rotate-90",
					)}
				/>
				<span className="min-w-0 flex-1 truncate">{title}</span>
				{count !== undefined &&
					(countKind ? (
						<StatusCapsule kind={countKind} label={String(count)} />
					) : (
						<span
							data-slot="count-capsule"
							className="inline-flex h-6 flex-none items-center rounded-full border border-border bg-secondary px-2 text-caption font-medium text-ink-subtle"
						>
							{count}
						</span>
					))}
			</button>
			<div
				id={id}
				className={cn(
					"grid transition-[grid-template-rows] duration-(--dur-3) ease-out",
					open ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
				)}
			>
				<div className="min-h-0 overflow-hidden">
					<div className="flex flex-col gap-2 px-3 pb-3 text-meta text-ink-subtle">{children}</div>
				</div>
			</div>
		</section>
	);
}
