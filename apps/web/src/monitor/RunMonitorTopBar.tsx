import type { RunView } from "@sfly/schema";
import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { notify } from "#/components/feedback/notify";
import { StatusPill } from "#/components/status";
import { TriggeredAt } from "#/components/via-tag";
import { shortId } from "#/lib/format";
import { member } from "#/lib/member-fields";
import { useProject, useProjects } from "#/lib/project";
import { runViewTransition } from "#/lib/view-transition";
import { RunDrawer } from "#/run-drawer/RunDrawer";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { ArrowLeftIcon, CopyIcon, PlayIcon } from "@/components/ui/icon";
import { Truncate } from "@/components/ui/truncate";
import { CancelQueueButton } from "./CancelQueueButton";
import { RunPresetInfo } from "./RunPresetInfo";
import {
	formatQueueWait,
	formatRunElapsed,
	type RunMonitorPhase,
	runMonitorTopbar,
} from "./run-monitor";

/**
 * 运行监控页（#1403 切片 1）的顶栏：portal 进壳层顶栏插槽。
 * 左：返回 · 面包屑「场景名 / 运行监控」· 运行号 mono · 耗时（02-C 是「已等待 N 秒」）· 状态胶囊 · 中性 tag「只读快照」。
 * 右：按三态（run-monitor.ts 的 runMonitorTopbar）出按钮：02-A 复制运行号 + 打开场景（主按钮），
 * 02-B 复制运行号 + 重新运行，02-C 取消排队 + 打开场景。「打开场景」跳 01 并带 `?run=`（D-14）。
 */
export function RunMonitorTopBar({
	run,
	name,
	phase,
	now,
}: {
	run: RunView;
	name: string | undefined;
	phase: RunMonitorPhase;
	now: number;
}) {
	const project = useProject();
	const projects = useProjects();
	const projectName =
		projects.data?.projects.find((item) => item.id === project)?.display_name ?? project;
	const navigate = useNavigate();
	const [rerunOpen, setRerunOpen] = useState(false);
	const model = runMonitorTopbar(phase);
	const elapsed = (run.ended_at ? Date.parse(run.ended_at) : now) - Date.parse(run.started_at);
	const elapsedText = phase === "queued" ? formatQueueWait(elapsed) : formatRunElapsed(elapsed);
	return (
		<>
			<Link
				to="/p/$project/runs"
				params={{ project }}
				aria-label="返回运行记录"
				title="返回运行记录"
				className={buttonVariants({ variant: "ghost", size: "sm" })}
			>
				<ArrowLeftIcon className="size-4" />
				运行记录
			</Link>
			<nav
				aria-label="面包屑"
				className="flex min-w-0 items-center gap-2 text-[13px] leading-[18px] text-muted-foreground"
			>
				<span className="max-w-32 truncate">{projectName}</span>
				<span aria-hidden>/</span>
				<span className="flex-none">运行记录</span>
				<span aria-hidden>/</span>
				<span className="truncate">
					{name === undefined ? "场景" : <Truncate parts={[member("scenario.name", name)]} />}
				</span>
				<span aria-hidden>/</span>
				<span className="flex-none text-foreground">运行监控</span>
			</nav>
			<span className="font-mono text-[13px] leading-[20px] text-primary">#{shortId(run.id)}</span>
			<span
				data-testid="run-elapsed"
				className="flex-none text-[13px] leading-[20px] text-ink-subtle"
			>
				{elapsedText}
			</span>
			<output data-testid="run-status" aria-live="polite" className="flex-none">
				<StatusPill kind={model.capsule.kind} pulse={phase === "running"} className="vt-run-state">
					{model.capsule.label}
				</StatusPill>
			</output>
			<Badge>只读快照</Badge>
			<span className="min-w-0 truncate text-[13px] leading-[20px] text-muted-foreground">
				<TriggeredAt by={run.triggered_by} via={run.triggered_via} at={run.started_at} />
			</span>
			{run.preset && <RunPresetInfo preset={run.preset} />}
			<span className="min-w-0 flex-1" />
			{model.buttons.map((b) => {
				if (b.id === "copy")
					return (
						<Button
							key={b.id}
							variant="default"
							onClick={() => {
								void navigator.clipboard?.writeText(run.id);
								notify.info("已复制运行号");
							}}
						>
							<CopyIcon />
							{b.label}
						</Button>
					);
				if (b.id === "open-scene")
					return (
						<Link
							key={b.id}
							to="/p/$project/orchestrations/$id"
							params={{ project, id: run.orchestration_id }}
							search={{ run: run.id }}
							viewTransition={runViewTransition("to-canvas")}
							className={buttonVariants({ variant: b.primary ? "primary" : "default" })}
						>
							{b.label}
						</Link>
					);
				if (b.id === "rerun")
					return (
						<Button key={b.id} variant="default" onClick={() => setRerunOpen(true)}>
							<PlayIcon />
							{b.label}
						</Button>
					);
				return <CancelQueueButton key={b.id} run={run} />;
			})}
			<RunDrawer
				open={rerunOpen}
				onOpenChange={setRerunOpen}
				title="重新运行"
				orchestrationId={run.orchestration_id}
				name={name ?? "场景"}
				rerunOf={run}
				onTriggered={(next) =>
					navigate({ to: "/p/$project/runs/$id", params: { project, id: next.id } })
				}
			/>
		</>
	);
}
