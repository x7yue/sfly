import { cn } from "#/lib/cn";
import { InfoIcon } from "@/components/ui/icon";
import type { ToastPhase } from "./toast-timing";

/**
 * Toast 的外观（SPEC 5.7）：玻璃胶囊卡片 300×46 · r-lg 12 · glass-72 + blur 20 + glass-border · 距底 28 居中；
 * 左侧 14 图标 accent-hover + 13/18 fg-1；出现 200ms translateY 8px → 0，离场 150ms；hover 暂停计时（见 toast-timing.ts）。
 * 读屏：role="status" aria-live="polite"（容器常驻，内容替换时播报）。
 * 减少动效时不做位移（motion-reduce:translate-y-0），停留改为 4s。
 */
export function Toast({
	message,
	phase,
	reducedMotion = false,
	className,
}: {
	message: React.ReactNode;
	phase: ToastPhase;
	reducedMotion?: boolean;
	className?: string;
}) {
	const visible = phase !== "hidden" && phase !== "exiting";
	return (
		// biome-ignore lint/a11y/useSemanticElements: SPEC 5.7 明确写 role="status" aria-live="polite"（容器常驻，内容替换时播报）
		<div
			data-slot="toaster"
			role="status"
			aria-live="polite"
			aria-atomic="true"
			className="pointer-events-none fixed inset-x-0 bottom-8 z-(--z-toast) flex justify-center"
		>
			{phase !== "hidden" && (
				<div
					data-slot="toast"
					data-phase={phase}
					className={cn(
						"border border-border bg-popover pointer-events-auto flex h-12 w-80 max-w-[calc(100vw-32px)] items-center gap-3 rounded-lg px-4 text-meta text-foreground shadow-menu transition-[opacity,translate] ease-out duration-(--dur-2)",
						phase === "exiting" ? "duration-(--dur-1)" : "duration-(--dur-3) ease-out-strong",
						visible || reducedMotion ? "translate-y-0 opacity-100" : "translate-y-2 opacity-0",
						reducedMotion && "transition-none translate-y-0",
						className,
					)}
				>
					<InfoIcon aria-hidden="true" className="size-4 shrink-0 text-(--primary)" />
					<span className="min-w-0 flex-1 truncate">{message}</span>
				</div>
			)}
		</div>
	);
}
