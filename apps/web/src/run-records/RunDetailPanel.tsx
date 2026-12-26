import type { RunListItem } from "@sfly/schema";
import { Link } from "@tanstack/react-router";
import { writeClipboard } from "#/components/feedback/clipboard";
import { notify } from "#/components/feedback/notify";
import { runStatusView, StatusCapsule, StatusDot } from "#/components/status";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { member } from "#/lib/member-fields";
import { useProject } from "#/lib/project";
import {
	runErrorCopyText,
	runPanelChains,
	runPanelErrorDetail,
	runPanelMeta,
	runPanelStats,
	runPanelSummary,
	runShortId,
} from "#/run-records/records-model";
import { Button, buttonVariants } from "@/components/ui/button";
import {
	BanIcon,
	CheckIcon,
	ChevronRightIcon,
	ClockIcon,
	TriangleAlertIcon,
	XIcon,
} from "@/components/ui/icon";
import { VersionTag } from "@/components/ui/small-parts";

/** 摘要卡的色调：图标气泡与标题按运行结果取 token。 */
const TONE: Record<
	"danger" | "ok" | "running" | "skipped",
	{ bubble: string; text: string; icon: React.ReactNode }
> = {
	danger: {
		bubble: "bg-danger-bg",
		text: "text-(--danger)",
		icon: <TriangleAlertIcon className="size-4" />,
	},
	ok: { bubble: "bg-ok-bg", text: "text-(--ok)", icon: <CheckIcon className="size-4" /> },
	running: {
		bubble: "bg-running-bg",
		text: "text-(--running)",
		icon: <ClockIcon className="size-4" />,
	},
	skipped: {
		bubble: "bg-skipped-bg",
		text: "text-(--skipped)",
		icon: <BanIcon className="size-4" />,
	},
};

/**
 * 04-D 右侧诊断面板：选中运行后的失败摘要、节点执行状态、错误详情、直达监控入口与画布链接。
 * 面板在宽屏上吸顶并自己滚动，切换舒适 / 紧凑密度时位置不动。
 * Esc 关闭由调用方处理（回焦到打开它的那一行或页头）；焦点留在打开它的那一行，↑/↓ 仍可在行间移动。
 */
export function RunDetailPanel({
	run,
	now,
	onClose,
}: {
	run: RunListItem;
	now: number;
	onClose: () => void;
}) {
	const project = useProject();
	const short = runShortId(run);
	const status = runStatusView(run.status, { cancelling: run.cancelling });
	const summary = runPanelSummary(run);
	const tone = TONE[summary.kind];
	const copyText = runErrorCopyText(run);
	const meta = runPanelMeta(run, now);
	const chains = runPanelChains(run);
	const stats = runPanelStats(run);
	const errorDetail = runPanelErrorDetail(run);

	return (
		<section
			aria-label={`运行 #${short} 详情`}
			tabIndex={-1}
			onKeyDown={(event) => {
				if (event.key === "Escape") {
					event.preventDefault();
					onClose();
				}
			}}
			className="flex w-full flex-col gap-4 rounded-lg border border-border bg-card p-4 xl:sticky xl:top-6 xl:max-h-[calc(100dvh-136px)] xl:w-130 xl:flex-none xl:overflow-y-auto"
		>
			<div className="flex items-center gap-2">
				<StatusCapsule kind={status.kind} label={status.label} />
				<VersionTag state="published" className="font-mono">
					v{run.orchestration_version}
				</VersionTag>
				<span className="flex-1" />
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					aria-label="关闭详情"
					onClick={onClose}
					className="text-muted-foreground hover:text-foreground"
				>
					<XIcon className="size-4" />
				</Button>
			</div>

			<div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
				<span className="font-mono text-section text-foreground">#{short}</span>
				<span className="text-section text-foreground">
					<UntrustedParts parts={[member("scenario.name", run.orchestration_name)]} />
				</span>
			</div>
			<p className="m-0 text-meta text-muted-foreground">{meta}</p>

			{/* 面板 r-lg 16、内边距 16：内嵌的摘要卡按同心公式取 max(4, 16 − 16) = 4（rounded-sm），不再和外层同为 16。 */}
			<div className="flex flex-col gap-2 rounded-sm border border-border bg-secondary p-4">
				<div className="flex items-start gap-3">
					<span
						className={cn(
							"inline-grid size-7 flex-none place-items-center rounded-full",
							tone.bubble,
							tone.text,
						)}
					>
						{tone.icon}
					</span>
					<div className="flex min-w-0 flex-1 flex-col gap-1">
						<span className={cn("text-body font-medium", tone.text)}>
							<UntrustedParts parts={summary.titleParts} />
						</span>
						<span className="text-caption text-ink-subtle">
							<UntrustedParts parts={summary.descriptionParts} />
						</span>
					</div>
				</div>
				{summary.codeLine && (
					<code className="block overflow-x-auto font-mono text-mono-sm whitespace-pre text-muted-foreground">
						{summary.codeLine}
					</code>
				)}
			</div>

			<ul className="m-0 grid list-none grid-cols-4 gap-2 p-0" aria-label="节点统计">
				{(
					[
						["节点", stats.total, "text-foreground"],
						["通过", stats.passed, "text-(--ok)"],
						["失败", stats.failed, stats.failed > 0 ? "text-(--danger)" : "text-foreground"],
						["未执行", stats.notRun, "text-muted-foreground"],
					] as const
				).map(([label, value, toneClass]) => (
					<li
						key={label}
						className="flex flex-col gap-1 rounded-md border border-border bg-card px-3 py-2"
					>
						<span className="text-caption text-muted-foreground">{label}</span>
						<span className={cn("font-mono text-lead", toneClass)}>{value}</span>
					</li>
				))}
			</ul>

			{errorDetail && (
				<section data-testid="panel-error-detail" className="flex flex-col gap-2">
					<h3 className="m-0 text-caption font-medium text-muted-foreground">错误详情</h3>
					<div className="flex flex-col gap-2 rounded-md border border-danger/40 bg-card p-3">
						{errorDetail.headline ? (
							<pre className="m-0 max-h-48 overflow-auto font-mono text-mono-sm break-words whitespace-pre-wrap text-foreground">
								<UntrustedText text={errorDetail.headline} />
							</pre>
						) : (
							<p className="m-0 text-meta text-muted-foreground">控制面没有留下错误信息。</p>
						)}
						<code className="block font-mono text-mono-sm text-muted-foreground">
							{`chain=${errorDetail.chain} · node=${errorDetail.nodeLabel ?? "unknown"}`}
						</code>
					</div>
				</section>
			)}

			{chains.length > 0 && (
				<section data-testid="panel-node-steps" className="flex flex-col gap-2">
					<h3 className="m-0 text-caption font-medium text-muted-foreground">节点执行顺序</h3>
					<ol className="m-0 flex list-none flex-col gap-2 p-0">
						{chains.map((chain) => (
							<li key={chain.id} className="flex flex-col gap-1">
								{chain.subflowName !== null && (
									<span className="text-caption text-muted-foreground">
										子流程 {chain.subflowName === "" ? "（未命名）" : chain.subflowName}
									</span>
								)}
								{chain.nodes.length === 0 ? (
									<span className="text-caption text-muted-foreground">这条链没有节点记录。</span>
								) : (
									<ul className="m-0 flex list-none flex-col p-0">
										{chain.nodes.map((node) => (
											<li
												key={node.key}
												className="flex items-center gap-2 border-b border-border py-1 last:border-b-0"
											>
												<StatusDot kind={node.kind} size="sm" />
												<span className="min-w-0 flex-1 truncate font-mono text-mono text-foreground">
													<UntrustedText text={node.node_id} />
												</span>
												<span className="flex-none text-caption text-muted-foreground">
													{node.statusLabel}
												</span>
											</li>
										))}
									</ul>
								)}
							</li>
						))}
					</ol>
				</section>
			)}

			<div className="mt-auto flex flex-wrap items-center gap-2">
				{copyText && (
					<Button
						type="button"
						variant="default"
						size="sm"
						onClick={() => writeClipboard(copyText, () => notify.success("已复制错误"))}
					>
						复制错误
					</Button>
				)}
				<Link
					to="/p/$project/runs/$id"
					params={{ project, id: run.id }}
					className={buttonVariants({ variant: "primary", size: "sm" })}
				>
					打开运行监控
					<ChevronRightIcon className="size-4" />
				</Link>
				<span className="flex-1" />
				<Link
					to="/p/$project/orchestrations/$id"
					params={{ project, id: run.orchestration_id }}
					className="inline-flex items-center gap-1 text-meta font-medium text-(--primary) hover:underline"
				>
					在画布中查看
					<ChevronRightIcon className="size-4" />
				</Link>
			</div>
		</section>
	);
}
