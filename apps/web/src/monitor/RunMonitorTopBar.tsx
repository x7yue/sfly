import { type RunView, runsApi } from "@sfly/schema";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeftIcon, CopyIcon, PlayIcon } from "lucide-react";
import { useState } from "react";
import { notify } from "#/components/feedback/notify";
import { StatusPill } from "#/components/status";
import { TriggeredAt } from "#/components/via-tag";
import { callApi } from "#/lib/api";
import { shortId } from "#/lib/format";
import { member } from "#/lib/member-fields";
import { useProject } from "#/lib/project";
import { runViewTransition } from "#/lib/view-transition";
import { RunDrawer } from "#/run-drawer/RunDrawer";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Truncate } from "@/components/ui/truncate";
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
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const [rerunOpen, setRerunOpen] = useState(false);
	const model = runMonitorTopbar(phase);
	const elapsed = (run.ended_at ? Date.parse(run.ended_at) : now) - Date.parse(run.started_at);
	const elapsedText = phase === "queued" ? formatQueueWait(elapsed) : formatRunElapsed(elapsed);
	const cancel = useMutation({
		mutationFn: () => callApi(runsApi.cancel, { params: { id: run.id } }),
		onSuccess: () => {
			void queryClient.invalidateQueries();
			notify.info("已请求取消运行");
		},
		onError: (error) => notify.error("取消失败", { description: error.message }),
	});

	return (
		<>
			<Link
				to="/p/$project/runs"
				params={{ project }}
				aria-label="返回运行记录"
				title="返回运行记录"
				className={buttonVariants({ variant: "ghost", size: "icon" })}
			>
				<ArrowLeftIcon />
			</Link>
			<nav
				aria-label="面包屑"
				className="flex min-w-0 items-center gap-1.5 text-[13px] leading-[18px] text-fg-3"
			>
				<span className="truncate">
					{name === undefined ? "场景" : <Truncate parts={[member("scenario.name", name)]} />}
				</span>
				<span aria-hidden>/</span>
				<span className="flex-none text-fg-1">运行监控</span>
			</nav>
			<span className="font-mono text-[13px] leading-[20px] text-accent-hover">
				#{shortId(run.id)}
			</span>
			<span data-testid="run-elapsed" className="flex-none text-[13px] leading-[20px] text-fg-2">
				{elapsedText}
			</span>
			<output data-testid="run-status" aria-live="polite" className="flex-none">
				<StatusPill kind={model.capsule.kind} pulse={phase === "running"} className="vt-run-state">
					{model.capsule.label}
				</StatusPill>
			</output>
			<Badge>只读快照</Badge>
			<span className="min-w-0 truncate text-[13px] leading-[20px] text-fg-3">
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
				return (
					<Button
						key={b.id}
						variant="danger"
						disabled={cancel.isPending}
						onClick={() => cancel.mutate()}
					>
						{b.label}
					</Button>
				);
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
