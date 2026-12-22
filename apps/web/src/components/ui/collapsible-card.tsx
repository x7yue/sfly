import { ChevronDownIcon } from "lucide-react";
import { useId, useState } from "react";
import { StatusCapsule, type StatusKind } from "#/components/status";
import { cn } from "#/lib/cn";

/**
 * 折叠卡（SPEC 5.7）：收起 44 高 r-lg 12 · raised + border · 头 14/22 500 fg-1 · 左 chev 14（旋转 150ms）· 右侧计数胶囊 24；
 * 展开：头 44 + body（行距 8，底部内边距 12），切换只切 body 不重排面板。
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
			className={cn("overflow-clip rounded-lg border border-border bg-raised text-fg-1", className)}
		>
			<button
				type="button"
				aria-expanded={open}
				aria-controls={id}
				onClick={() => setOpen((o) => !o)}
				className="flex h-11 w-full cursor-pointer items-center gap-2 px-3 text-left text-body font-medium text-fg-1"
			>
				<ChevronDownIcon
					aria-hidden="true"
					className={cn(
						"size-3.5 shrink-0 text-fg-3 transition-transform duration-(--dur-fast)",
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
							className="inline-flex h-6 flex-none items-center rounded-pill border border-border bg-raised px-2.5 text-caption font-medium text-fg-2"
						>
							{count}
						</span>
					))}
			</button>
			<div
				id={id}
				className={cn(
					"grid transition-[grid-template-rows] duration-(--dur-base) ease-out",
					open ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
				)}
			>
				<div className="min-h-0 overflow-hidden">
					<div className="flex flex-col gap-2 px-3 pb-3 text-meta text-fg-2">{children}</div>
				</div>
			</div>
		</section>
	);
}
