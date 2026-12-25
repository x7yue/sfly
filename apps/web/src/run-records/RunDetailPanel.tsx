import type { RunListItem } from "@sfly/schema";
import { Link } from "@tanstack/react-router";
import { writeClipboard } from "#/components/feedback/clipboard";
import { notify } from "#/components/feedback/notify";
import { runStatusView, StatusCapsule } from "#/components/status";
import { UntrustedParts } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { member } from "#/lib/member-fields";
import { useProject } from "#/lib/project";
import {
	runErrorCopyText,
	runPanelMeta,
	runPanelSummary,
	runShortId,
} from "#/run-records/records-model";
import { buttonVariants } from "@/components/ui/button";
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
 * 04-D 右侧详情面板：选中运行后的结果摘要、动作入口与画布链接。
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
			className="flex w-full flex-col gap-4 rounded-lg border border-border bg-card p-4 xl:w-130 xl:flex-none"
		>
			<div className="flex items-center gap-2">
				<StatusCapsule kind={status.kind} label={status.label} />
				<VersionTag state="published" className="font-mono">
					v{run.orchestration_version}
				</VersionTag>
				<span className="flex-1" />
				<button
					type="button"
					aria-label="关闭详情"
					onClick={onClose}
					className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
				>
					<XIcon className="size-4" />
				</button>
			</div>

			<div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
				<Link
					to="/p/$project/runs/$id"
					params={{ project, id: run.id }}
					className="font-mono text-section text-(--primary) hover:underline"
				>
					#{short}
				</Link>
				<span className="text-section text-foreground">
					<UntrustedParts parts={[member("scenario.name", run.orchestration_name)]} />
				</span>
			</div>
			<p className="m-0 text-meta text-muted-foreground">{meta}</p>

			<div className="flex flex-col gap-2 rounded-lg border border-border bg-secondary p-4">
				<div className="flex items-start gap-2.5">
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

			<div className="flex flex-wrap items-center gap-2">
				{copyText && (
					<button
						type="button"
						className={buttonVariants({ variant: "default", size: "sm" })}
						onClick={() => writeClipboard(copyText, () => notify.success("已复制错误"))}
					>
						复制错误
					</button>
				)}
				<Link
					to="/p/$project/runs/$id"
					params={{ project, id: run.id }}
					className={buttonVariants({ variant: "default", size: "sm" })}
				>
					打开运行监控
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
