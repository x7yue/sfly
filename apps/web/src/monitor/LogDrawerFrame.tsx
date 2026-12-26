import type { ReactNode } from "react";
import { cn } from "#/lib/cn";

/**
 * 日志抽屉的外框（#1400 切片 5，pages-core 02-A）：720×280 的玻璃面板 r-xl，头部 40 高
 * （标题 13/18 fg-1、副题与右侧状态 12/16 fg-3，下面一条 glass-line 分隔线），正文是 sunk 底上的等宽 13/21。
 * 02 页面本切片不重做（#1403）：这里只提供可复用的外框组件，不接进 MonitorPage。
 */
export const LOG_DRAWER_SIZE = { width: 720, height: 280 } as const;

export function LogDrawerFrame({
	title,
	subtitle,
	status,
	children,
	docked = false,
}: {
	title: ReactNode;
	subtitle?: ReactNode;
	/** 右侧的状态（如「已停读 · 新增 24 行」）。 */
	status?: ReactNode;
	children: ReactNode;
	/** 停靠在画布下方、占满整宽（运行监控页的日志台）；默认是 720×280 的浮层。 */
	docked?: boolean;
}) {
	return (
		<section
			aria-label={typeof title === "string" ? title : undefined}
			className={cn(
				"bg-popover relative flex flex-col overflow-hidden",
				docked
					? "w-full flex-none border-0 border-t border-border"
					: "rounded-lg border border-border",
			)}
			style={
				docked
					? { height: LOG_DRAWER_SIZE.height }
					: { width: LOG_DRAWER_SIZE.width, height: LOG_DRAWER_SIZE.height }
			}
		>
			<header className="flex h-10 flex-none items-center gap-2 border-b border-border px-4">
				<span className="text-[13px] leading-[18px] text-foreground">{title}</span>
				{subtitle && (
					<span className="text-[12px] leading-[16px] text-muted-foreground">{subtitle}</span>
				)}
				{status && (
					<span className="ml-auto text-[12px] leading-[16px] text-muted-foreground">{status}</span>
				)}
			</header>
			<div className="min-h-0 flex-1 overflow-auto bg-surface-inset px-4 py-2 font-mono text-[13px] leading-[21px]">
				{children}
			</div>
		</section>
	);
}
