import type { RunListItem } from "@sfly/schema";
import { Link, useNavigate } from "@tanstack/react-router";
import { ChainBar, ChainProgressCount, listChainLabel } from "#/components/chain-progress";
import { NodeName } from "#/components/node-name";
import { nodeStatusView, runStatusView, StatusDot, StatusPill } from "#/components/status";
import { UntrustedParts } from "#/components/untrusted-text";
import { TriggeredAt } from "#/components/via-tag";
import { ACTION, ELAPSED_LABEL, moreLabel } from "#/lib/copy";
import { formatElapsed, formatProgress, shortId } from "#/lib/format";
import { LIVE_POLL_MS } from "#/lib/polling";
import { useProject } from "#/lib/project";
import { fixed, joinParts } from "#/lib/untrusted-text";
import { NodePrimaryMetric } from "#/metrics/PrimaryMetric";
import { catalogEntry } from "#/metrics/use-primary-metric";
import { CancelRunButton } from "#/monitor/CancelRunDialog";
import { useMetricCatalog } from "#/monitor/use-run-metrics";
import { ScenarioWithPreset } from "#/presets/ScenarioWithPreset";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";

/** 卡片上最多列出的当前节点数。 */
const MAX_ACTIVE = 3;

/**
 * 进行中的运行（原型 runCard）：场景、版本、已运行时长、各链进度、失败的子流程、
 * 还没结束的节点（各带状态标签）与主指标（节点类型有主指标时，#43）或进度，「打开运行监控」「取消运行」。
 * 点卡片空白处也进入运行监控。
 */
export function RunCard({ run, now }: { run: RunListItem; now: number }) {
	const project = useProject();
	const navigate = useNavigate();
	// 主指标：运行的指标目录在当前节点变化时重新获取，序列由各节点定时查询。
	const shown = run.active_nodes.slice(0, MAX_ACTIVE);
	const signature = shown.map((n) => `${n.chain_instance_id}/${n.node_id}:${n.status}`).join(",");
	const catalog = useMetricCatalog(run.id, signature, shown.length > 0);
	const failedSubflows = run.failures.filter((f) => f.subflow);
	const open = () => void navigate({ to: "/p/$project/runs/$id", params: { project, id: run.id } });
	const status = runStatusView(run.status, { cancelling: run.cancelling });
	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: 键盘用户用卡片里的「打开运行监控」链接
		<article
			aria-label={`运行 ${shortId(run.id)}`}
			onClick={(event) => {
				// 弹窗经 portal 渲染，事件仍会冒泡到这里：只处理卡片自身 DOM 内、不在链接与按钮上的点击。
				const target = event.target as HTMLElement;
				if (event.currentTarget.contains(target) && !target.closest("a, button")) open();
			}}
			data-list-item
			className="flex cursor-pointer flex-col gap-1.5 rounded-xl border border-border-soft bg-surface px-3.5 py-3 transition-colors hover:border-border-strong has-[:focus-visible]:border-border-strong"
		>
			<div className="flex items-center gap-2 whitespace-nowrap">
				<StatusPill kind={status.kind} pulse>
					{status.label}
				</StatusPill>
				<ScenarioWithPreset
					name={run.orchestration_name}
					preset={run.preset}
					className="font-semibold"
				/>
				<Badge className="font-mono">v{run.orchestration_version}</Badge>
				<span data-slot="run-id" className="font-mono text-xs text-fg-3">
					{shortId(run.id)}
				</span>
				<span className="flex-1" />
				<span className="font-mono text-sm" title={ELAPSED_LABEL}>
					{formatElapsed(now - Date.parse(run.started_at))}
				</span>
			</div>
			<div className="text-xs text-fg-3">
				<TriggeredAt
					by={run.triggered_by}
					via={run.triggered_via}
					session={run.session}
					at={run.started_at}
				/>
				{failedSubflows.length > 0 && (
					<>
						{" · "}
						<span className="text-danger-fg">
							<UntrustedParts parts={joinParts(failedSubflows.map(listChainLabel), fixed`、`)} />{" "}
							失败
						</span>
					</>
				)}
			</div>
			<div className="flex flex-col gap-1.5 py-1">
				{run.chains
					.filter((c) => c.nodes.length > 0)
					.map((chain) => (
						<div key={chain.id} className="flex items-center gap-2.5 text-sm">
							<span className="max-w-50 min-w-18 flex-none truncate text-fg-2">
								<UntrustedParts parts={listChainLabel(chain)} />
							</span>
							<ChainBar label={listChainLabel(chain)} nodes={chain.nodes} />
							<ChainProgressCount nodes={chain.nodes} />
						</div>
					))}
			</div>
			{run.active_nodes.length > 0 && (
				<ul className="m-0 flex list-none flex-col gap-1 border-t border-border-soft p-0 pt-2">
					{shown.map((node) => (
						<li
							key={`${node.chain_instance_id}/${node.node_id}`}
							className="flex items-center gap-2 text-sm whitespace-nowrap"
						>
							<StatusDot kind={nodeStatusView(node.status).kind} />
							<NodeName node={node} />
							<span className="flex-none text-xs text-fg-3">
								{nodeStatusView(node.status).label}
							</span>
							<NodePrimaryMetric
								runId={run.id}
								entry={catalogEntry(catalog.data, node.chain_instance_id, node.node_id)}
								status={node.status}
								poll={LIVE_POLL_MS}
								variant="inline"
								className="ml-auto max-w-[60%] flex-none text-xs"
								fallback={
									node.progress && (
										<span className="ml-auto font-mono text-xs text-fg-2">
											{formatProgress(node.progress.current, node.progress.total, " / ")}
										</span>
									)
								}
							/>
						</li>
					))}
					{run.active_nodes.length > MAX_ACTIVE && (
						<li className="text-xs text-fg-3">{moreLabel(run.active_nodes.length - MAX_ACTIVE)}</li>
					)}
				</ul>
			)}
			<div className="flex gap-1.5 pt-1">
				<Link
					to="/p/$project/runs/$id"
					params={{ project, id: run.id }}
					data-list-primary
					className={buttonVariants({ size: "sm" })}
				>
					{ACTION.openRun}
				</Link>
				{run.status === "running" && (
					<span className="ml-auto">
						<CancelRunButton
							size="sm"
							variant="ghost"
							runId={run.id}
							orchestrationId={run.orchestration_id}
							orchestrationVersion={run.orchestration_version}
							cancelling={run.cancelling}
						/>
					</span>
				)}
			</div>
		</article>
	);
}
