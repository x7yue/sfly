import { subflowLabels } from "@sfly/orchestration";
import { orchestrationsApi, type RunView, type StoredOrchestrationDocument } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ReactFlowProvider } from "@xyflow/react";
import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useCanvasTopbar } from "#/components/app-shell/AppShell";
import type { CanvasInfo } from "#/components/canvas/context";
import { FlowCanvas } from "#/components/canvas/FlowCanvas";
import { type SfNode, toFlow } from "#/components/canvas/flow";
import { INSPECTOR_MARGIN, INSPECTOR_SIZE } from "#/components/canvas/geometry";
import { usePackageTitles } from "#/components/canvas/package-titles";
import { NO_SELECTION, selectNode } from "#/components/canvas/selection";
import { Banner } from "#/components/feedback/banner";
import { StatusPill } from "#/components/status";
import { UntrustedText } from "#/components/untrusted-text";
import { useRunDecorations } from "#/editor/run-state/RunState";
import { runOverlay } from "#/editor/run-state/run-overlay";
import { useRunMotion } from "#/editor/run-state/use-run-motion";
import { apiQuery } from "#/lib/api";
import { ACTION, MESSAGE } from "#/lib/copy";
import { shortId } from "#/lib/format";
import { useProject } from "#/lib/project";
import { useNow } from "#/lib/use-now";
import { CancelRunButton } from "#/monitor/CancelRunDialog";
import { LogDrawerFrame } from "#/monitor/LogDrawerFrame";
import { useLiveRun } from "#/monitor/live-run";
import { runMonitorLink } from "#/monitor/run-link";
import {
	autoSelectedNode,
	nodeStatusVisual,
	runMonitorPhase,
	runMonitorTopbar,
} from "#/monitor/run-monitor";
import { attemptsSignature, useMetricCatalog } from "#/monitor/use-run-metrics";
import { versionQuery } from "#/versions/queries";
import { buttonVariants } from "@/components/ui/button";
import { RunMonitorTopBar } from "./RunMonitorTopBar";
import type { MonitorSearch } from "./run-link";

/**
 * 运行监控页（#1403 切片 1）：套壳层的画布凹槽，顶栏三态（02-A 运行中 / 02-B 失败定位 / 02-C 等待 Agent 槽位），
 * 只读画布复用 01 的 FlowCanvas / 节点卡 / 连线（运行态叠加沿用 useRunDecorations，运行中连线流动由 FlowEdge 的
 * motion-safe 流动虚线负责），右侧检查器；失败节点自动选中并显示错误摘要与重试。
 * 旧版全屏监控（时间线 + 五个页签）仍由 `?view=` / `?tab=` / `?at=` 进入（见路由），本页也提供「查看节点日志」等入口。
 */
export function RunMonitorPage({ runId, address }: { runId: string; address: MonitorSearch }) {
	const live = useLiveRun(runId);
	const run = live.data;
	const orchestration = useQuery({
		...apiQuery(orchestrationsApi.get, { params: { id: run?.orchestration_id ?? "" } }),
		enabled: !!run,
	});
	const version = useQuery({
		...versionQuery(run?.orchestration_id ?? "", run?.orchestration_version ?? 0),
		enabled: !!run && (run.orchestration_version ?? 0) > 0,
	});
	const signature = useMemo(() => (run ? attemptsSignature(run) : ""), [run]);
	const metrics = useMetricCatalog(run?.id ?? "", signature, !!run);
	const now = useNow(run?.status === "running");
	if (!run) {
		return (
			<output
				aria-label={MESSAGE.loading}
				className="absolute inset-0 grid place-items-center bg-sunk text-body text-fg-3"
			>
				{MESSAGE.loading}
			</output>
		);
	}
	return (
		<Loaded
			key={runId}
			run={run}
			name={orchestration.data?.name}
			doc={version.data?.document}
			metrics={metrics.data}
			now={now}
			address={address}
		/>
	);
}

function Loaded({
	run,
	name,
	doc,
	metrics,
	now,
	address,
}: {
	run: RunView;
	name: string | undefined;
	doc: StoredOrchestrationDocument | undefined;
	metrics: ReturnType<typeof useMetricCatalog>["data"];
	now: number;
	address: MonitorSearch;
}) {
	const project = useProject();
	const topbar = useCanvasTopbar();
	const phase = runMonitorPhase(run);
	const model = runMonitorTopbar(phase);
	const overlay = useMemo(() => runOverlay(run), [run]);
	const decorations = useRunDecorations(run, overlay, metrics, now);
	const flow = useMemo(() => (doc ? toFlow(doc) : undefined), [doc]);
	const motion = useRunMotion(run, overlay, flow?.edges);
	const titleOf = usePackageTitles();
	const info: CanvasInfo = useMemo(
		() => ({
			defaultAgent: doc?.default_agent ?? "",
			titleOf,
			packages: doc?.packages ?? {},
			subflowLabelOf: doc ? subflowLabels(doc) : () => undefined,
			warnings: new Map(),
		}),
		[doc, titleOf],
	);
	const [selection, setSelection] = useState(() => {
		const id = autoSelectedNode(run, address.node);
		return id ? selectNode(id) : NO_SELECTION;
	});
	const selectedId =
		selection.kind === "nodes" && selection.ids.length === 1 ? selection.ids[0] : null;
	const summary = selectedId ? overlay.node(selectedId) : undefined;
	const node =
		selectedId && flow ? flow.nodes.find((n) => n.id === selectedId)?.data.node : undefined;
	const [inspectorOpen, setInspectorOpen] = useState(true);
	const inspectorSpace = inspectorOpen ? INSPECTOR_SIZE.width + INSPECTOR_MARGIN : 0;
	const failed = phase === "failed";
	const error = summary?.node.error ?? summary?.node.attempts.at(-1)?.error ?? null;
	const errorKind = error?.kind ?? "";
	const errorMessage = error?.message ?? "";
	const errorDetail = error ? `${error.kind}: ${errorMessage}` : "";

	return (
		<>
			{topbar &&
				createPortal(<RunMonitorTopBar run={run} name={name} phase={phase} now={now} />, topbar)}
			<div className="absolute inset-0 overflow-hidden bg-sunk">
				{run.secrets_oversize && (
					<div
						data-testid="secrets-oversize"
						className="absolute top-3 right-3 left-3 z-20 mx-auto max-w-xl"
					>
						<Banner tone="warn" title={MESSAGE.secretsOversize} />
					</div>
				)}
				{flow && doc ? (
					<ReactFlowProvider>
						<FlowCanvas
							label={`运行监控画布：${name ?? "场景"}`}
							editable={false}
							nodes={flow.nodes as SfNode[]}
							edges={flow.edges}
							annotations={doc.annotations ?? []}
							info={info}
							selection={selection}
							onSelect={setSelection}
							{...decorations}
							{...motion}
							insets={{ top: 0, right: inspectorSpace, bottom: 0, left: 0 }}
							inspector={{ open: inspectorOpen, onToggle: () => setInspectorOpen((o) => !o) }}
						>
							{inspectorOpen && (
								<aside
									aria-label="检查器"
									className="glass-surface absolute top-3 right-3 z-10 flex flex-col overflow-hidden rounded-2xl"
									style={{
										width: INSPECTOR_SIZE.width,
										height: `min(${INSPECTOR_SIZE.height}px, calc(100% - ${2 * INSPECTOR_MARGIN}px))`,
									}}
								>
									<div className="flex flex-none items-center gap-2 border-b border-border px-5 py-3">
										<span className="text-lead text-fg-1">
											{node ? (
												<UntrustedText text={summary?.node.display_name ?? selectedId ?? ""} />
											) : (
												"运行概况"
											)}
										</span>
										{summary && (
											<span className="ml-auto" data-testid="node-summary">
												<StatusPill kind={nodeStatusVisual(summary.state).kind}>
													{nodeStatusVisual(summary.state).label}
												</StatusPill>
											</span>
										)}
									</div>
									<div className="min-h-0 flex-1 overflow-auto px-5 py-3 text-body text-fg-2">
										{summary && failed && error && (
											<div
												data-testid="failure-area"
												className="mb-3 rounded-lg border border-danger/40 p-3"
											>
												<StatusPill kind="danger">
													<UntrustedText text={errorKind} />
												</StatusPill>
												<div className="mt-1 whitespace-pre-wrap break-words text-meta">
													<UntrustedText text={errorMessage} />
												</div>
											</div>
										)}
										{summary ? (
											<p className="m-0 text-meta text-fg-3">
												Agent：{summary.node.agent ?? "—"} · 尝试 {summary.node.attempts.length} 次
											</p>
										) : (
											<p className="m-0 text-meta text-fg-3">
												运行 #{shortId(run.id)} · {model.capsule.label}
											</p>
										)}
									</div>
									<div className="flex flex-none gap-2 border-t border-border px-5 py-3">
										{failed && summary && error ? (
											<>
												<button
													type="button"
													className={buttonVariants({
														variant: "default",
														className: "h-9 flex-1",
													})}
													onClick={() => void navigator.clipboard?.writeText(errorDetail)}
												>
													{ACTION.copyErrorDetails}
												</button>
												<Link
													to="/p/$project/orchestrations/$id"
													params={{ project, id: run.orchestration_id }}
													search={{ run: run.id }}
													className={buttonVariants({
														variant: "primary",
														className: "h-9 flex-1",
													})}
												>
													重试此节点
												</Link>
											</>
										) : (
											<>
												<Link
													{...runMonitorLink(run.id, {
														view: "detail",
														node: selectedId ?? undefined,
														tab: "logs",
													})}
													className={buttonVariants({
														variant: "default",
														className: "h-9 flex-1",
													})}
												>
													查看节点日志
												</Link>
												{run.status === "running" && (
													<CancelRunButton
														runId={run.id}
														orchestrationId={run.orchestration_id}
														orchestrationVersion={run.orchestration_version}
														cancelling={run.cancel !== null}
														variant="danger"
													/>
												)}
											</>
										)}
									</div>
								</aside>
							)}
							<div className="absolute bottom-3 left-3 z-10">
								<LogDrawerFrame
									title="运行日志"
									subtitle={`#${shortId(run.id)} · ${name ?? "场景"}`}
									status={
										<Link
											{...runMonitorLink(run.id, {
												view: "detail",
												node: selectedId ?? undefined,
												tab: "logs",
											})}
											className="underline"
										>
											查看完整日志
										</Link>
									}
								>
									<p className="m-0 text-fg-3">
										{phase === "queued"
											? "尚无新日志"
											: "日志抽屉接入留待切片 2；完整日志在详情页。"}
									</p>
								</LogDrawerFrame>
							</div>
						</FlowCanvas>
					</ReactFlowProvider>
				) : (
					<output
						aria-label={MESSAGE.loading}
						className="absolute inset-0 grid place-items-center text-body text-fg-3"
					>
						{MESSAGE.loading}
					</output>
				)}
			</div>
		</>
	);
}
