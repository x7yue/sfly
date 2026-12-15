import type { UseQueryResult } from "@tanstack/react-query";
import { cn } from "cn";
import { CopyIcon, RotateCwIcon } from "lucide-react";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { ApiError } from "#/lib/api";
import { ACTION, MESSAGE } from "#/lib/copy";
import { type TextPart, untrustedPartsPlain } from "#/lib/untrusted-text";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";
import { writeClipboard } from "./clipboard";
import { notify } from "./notify";

/**
 * 统一的空状态、加载骨架、错误提示（docs/DESIGN-SYSTEM.md §6.3「空、加载、错误、禁用」）。
 * 列表页用 QueryView 把一个查询的四种状态（加载 / 错误 / 空 / 有数据）接到这些组件上：
 *
 *   <QueryView query={agents} loading={<TableSkeleton columns={8} />}
 *     isEmpty={(d) => d.agents.length === 0} empty={<EmptyState … />} errorTitle="无法加载 Agent">
 *     {(data) => <AgentTable agents={data.agents} />}
 *   </QueryView>
 */

export function EmptyState({
	icon,
	title,
	description,
	children,
	className,
}: {
	icon?: React.ReactNode;
	/** 标题；拼着别人写的文字时传各段（地址里的项目标识，#714）。 */
	title: string | readonly TextPart[];
	description?: React.ReactNode;
	/** 下一步操作：按钮、命令示例等。 */
	children?: React.ReactNode;
	className?: string;
}) {
	return (
		<section
			aria-label={typeof title === "string" ? title : untrustedPartsPlain(title)}
			className={cn("px-5 py-14 text-center text-fg-2 [&_svg]:size-4", className)}
		>
			{icon && (
				<div className="mx-auto mb-3.5 grid size-11 place-items-center rounded-xl border border-border bg-raised text-fg-3">
					{icon}
				</div>
			)}
			<h3 className="m-0 mb-1.5 text-base font-semibold text-fg-1">
				{typeof title === "string" ? title : <UntrustedParts parts={title} />}
			</h3>
			{description && (
				<p className="mx-auto mt-0 mb-4 max-w-[40em] text-sm text-balance">{description}</p>
			)}
			{children}
		</section>
	);
}

/**
 * 表格形状的加载骨架（原型 stateBlock('loading')）：rows 行 × columns 列。
 * 出现前先等 200ms：本地加载往往不到 200ms 就完成，骨架一闪而过比直接显示内容更像卡了一下。
 */
export function TableSkeleton({ columns, rows = 5 }: { columns: number; rows?: number }) {
	const widths = ["70%", "40%", "55%", "30%", "45%", "35%", "50%"];
	return (
		<output
			aria-label={MESSAGE.loading}
			aria-busy="true"
			className="block transition-opacity delay-200 duration-(--motion-base) starting:opacity-0"
		>
			<Table>
				<TableBody>
					{Array.from({ length: rows }, (_, r) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: 骨架行没有标识
						<TableRow key={r} className="hover:bg-transparent">
							{Array.from({ length: columns }, (_, c) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: 骨架列没有标识
								<TableCell key={c} className="py-3">
									<Skeleton className="h-3" style={{ width: widths[c % widths.length] }} />
								</TableCell>
							))}
						</TableRow>
					))}
				</TableBody>
			</Table>
		</output>
	);
}

/**
 * 机架面板形状的加载骨架（Agent 管理页）：count 个面板，每个是一行头部和一排槽位格。
 * 出现前同样先等 200ms，见 {@link TableSkeleton}。
 */
export function RackSkeleton({ count = 2 }: { count?: number }) {
	return (
		<output
			aria-label={MESSAGE.loading}
			aria-busy="true"
			className="flex flex-col gap-3 transition-opacity delay-200 duration-(--motion-base) starting:opacity-0"
		>
			{Array.from({ length: count }, (_, r) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: 骨架面板没有标识
				<div key={r} className="overflow-clip rounded-lg border border-border-soft bg-surface">
					<div className="flex items-center gap-3.5 border-b border-border-soft px-4 py-3">
						<Skeleton className="h-4 w-14" />
						<Skeleton className="h-4 w-32" />
						<Skeleton className="h-3 w-48" />
					</div>
					<div className="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-2 px-4 pt-3 pb-3.5">
						<Skeleton className="h-16 rounded-lg" />
						<Skeleton className="h-16 rounded-lg" />
					</div>
				</div>
			))}
		</output>
	);
}

/** 错误的一行摘要，用于错误详情：`GET /api/agents → 503 internal_error`。 */
function errorSummary(error: unknown): string {
	if (error instanceof ApiError) {
		const request = error.method && error.path ? `${error.method} /api${error.path} → ` : "";
		const status = error.status ? `${error.status} ` : "";
		return `${request}${status}${error.code}`;
	}
	return error instanceof Error ? error.message : String(error);
}

const isForeignErrorResponse = (error: ApiError) => error.code === "http_error";

function errorDetailsText(error: unknown): string {
	const lines = [errorSummary(error)];
	if (error instanceof Error) lines.push(error.message);
	if (error instanceof ApiError && !isForeignErrorResponse(error) && error.details !== undefined) {
		lines.push(JSON.stringify(error.details, null, 2));
	}
	return lines.join("\n");
}

/** 加载失败（原型 `.err`）：标题、原因、错误详情，「重试」与「复制错误详情」。 */
export function ErrorState({
	title,
	error,
	onRetry,
	className,
}: {
	title: string;
	error: unknown;
	onRetry?: () => void;
	className?: string;
}) {
	const message =
		error instanceof ApiError && error.status === 0
			? "无法连接控制面，请检查网络或控制面是否在运行。"
			: error instanceof Error
				? error.message
				: String(error);
	return (
		<div
			role="alert"
			className={cn(
				"mx-auto my-10 max-w-[520px] rounded-lg border border-danger-line bg-danger-soft px-4.5 py-4",
				className,
			)}
		>
			<h3 className="m-0 mb-1.5 text-base font-semibold text-danger-fg">{title}</h3>
			{/* 错误信息一律经 `UntrustedText`（#699）：里面可能拼着 Agent 报的原文。 */}
			<p className="m-0 mb-2.5 text-sm text-fg-2">
				<UntrustedText text={message} mode="text" />
			</p>
			<code className="block font-mono text-xs wrap-anywhere text-fg-2">
				<UntrustedText text={errorSummary(error)} mode="text" />
			</code>
			<div className="mt-3 flex gap-2">
				{onRetry && (
					<Button onClick={onRetry}>
						<RotateCwIcon />
						{ACTION.retry}
					</Button>
				)}
				<Button
					variant="ghost"
					onClick={() =>
						writeClipboard(errorDetailsText(error), () => notify.success("已复制错误详情"))
					}
				>
					<CopyIcon />
					{ACTION.copyErrorDetails}
				</Button>
			</div>
		</div>
	);
}

/** 把一个查询的加载 / 错误 / 空 / 有数据四种状态接到统一的组件上。 */
export function QueryView<T>({
	query,
	loading,
	errorTitle,
	isEmpty,
	empty,
	children,
}: {
	query: UseQueryResult<T>;
	loading: React.ReactNode;
	errorTitle: string;
	isEmpty?: (data: T) => boolean;
	empty?: React.ReactNode;
	children: (data: T) => React.ReactNode;
}) {
	// 已有数据时后台刷新失败不打断页面（数据保留），只在没有数据时显示错误。
	if (query.data === undefined) {
		if (query.isError) {
			return <ErrorState title={errorTitle} error={query.error} onRetry={() => query.refetch()} />;
		}
		return loading;
	}
	if (isEmpty?.(query.data)) return empty;
	return children(query.data);
}

/** 带外壳的页面整页还在读（例如按 ID 的详情页在核对资源属于哪个项目）：一行「加载中」。 */
export function PageLoading() {
	return (
		<output aria-label={MESSAGE.loading} className="block px-8 pt-5 text-sm text-fg-3">
			{MESSAGE.loading}
		</output>
	);
}
