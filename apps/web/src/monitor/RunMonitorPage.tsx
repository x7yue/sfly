import { subflowLabels } from "@sfly/orchestration";
import { orchestrationsApi, type RunView, type StoredOrchestrationDocument } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ReactFlowProvider } from "@xyflow/react";
import { useCallback, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type ActionFilter, NO_FILTER } from "#/actions/action-details";
import { useCanvasTopbar } from "#/components/app-shell/AppShell";
import type { CanvasInfo } from "#/components/canvas/context";
import { FlowCanvas } from "#/components/canvas/FlowCanvas";
import { type SfNode, toFlow } from "#/components/canvas/flow";
import { INSPECTOR_MARGIN, INSPECTOR_SIZE } from "#/components/canvas/geometry";
import { usePackageTitles } from "#/components/canvas/package-titles";
import { NO_SELECTION, selectNode } from "#/components/canvas/selection";
import { Banner } from "#/components/feedback/banner";
import { nodeStatusView, StatusPill } from "#/components/status";
import { UntrustedText } from "#/components/untrusted-text";
import { useRunDecorations } from "#/editor/run-state/RunState";
import { runOverlay } from "#/editor/run-state/run-overlay";
import { useRunMotion } from "#/editor/run-state/use-run-motion";
import { apiQuery } from "#/lib/api";
import { ACTION, attemptLabel, MESSAGE } from "#/lib/copy";
import { shortId } from "#/lib/format";
import { useProject } from "#/lib/project";
import { useNow } from "#/lib/use-now";
import { ActionsTab } from "#/monitor/ActionsTab";
import { ArtifactsTab, IoTab, noAttempt } from "#/monitor/AttemptTabs";
import { CancelRunButton } from "#/monitor/CancelRunDialog";
import { useLiveRun } from "#/monitor/live-run";
import { type MonitorSearch, runMonitorLink } from "#/monitor/run-link";
import {
	autoSelectedNode,
	nodeStatusVisual,
	runMonitorPhase,
	runMonitorTopbar,
} from "#/monitor/run-monitor";
import { attemptsSignature, useMetricCatalog } from "#/monitor/use-run-metrics";
import { versionQuery } from "#/versions/queries";
import { Button, buttonVariants } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { INSPECTOR_TABS, type InspectorTab } from "./inspector-tabs";
import { RunLogDrawer } from "./RunLogDrawer";
import { RunMonitorTopBar } from "./RunMonitorTopBar";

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
				className="absolute inset-0 grid place-items-center bg-surface-inset text-body text-muted-foreground"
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
	const [tab, setTab] = useState<InspectorTab>("run");
	const [actionFilter, setActionFilter] = useState<ActionFilter>(NO_FILTER);
	const drawer = useRef<HTMLDivElement>(null);
	const focusDrawer = useCallback(() => {
		const log = drawer.current?.querySelector<HTMLElement>('[role="log"]');
		log?.scrollIntoView({ block: "nearest" });
		log?.focus();
	}, []);
	const chain = summary?.chain;
	const logScope = useMemo(
		() =>
			chain && summary
				? [{ chain_instance_id: chain.id, node_id: summary.node.node_id }]
				: undefined,
		[chain, summary],
	);
	const drawerNode = summary?.node.display_name ?? selectedId;
	const lastAttempt = summary?.node.attempts.at(-1);
	const drawerSubtitle = `#${shortId(run.id)} · ${drawerNode ?? name ?? "场景"}`;
	const navigate = useNavigate();

	return (
		<>
			{topbar &&
				createPortal(<RunMonitorTopBar run={run} name={name} phase={phase} now={now} />, topbar)}
			<div className="absolute inset-0 flex flex-col overflow-hidden bg-surface-inset">
				{flow && doc ? (
					<ReactFlowProvider>
						{/* 画布区与日志台上下分区停靠：工具条和小地图留在画布区底部，日志台在分区下方，互不遮挡。 */}
						<div className="relative min-h-0 flex-1 overflow-hidden">
							{run.secrets_oversize && (
								<div
									data-testid="secrets-oversize"
									className="absolute top-3 right-3 left-3 z-20 mx-auto max-w-xl"
								>
									<Banner tone="warn" title={MESSAGE.secretsOversize} />
								</div>
							)}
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
										className="border border-border bg-popover absolute top-3 right-3 z-10 flex flex-col overflow-hidden rounded-xl"
										style={{
											width: INSPECTOR_SIZE.width,
											height: `calc(100% - ${2 * INSPECTOR_MARGIN}px)`,
										}}
									>
										<div className="flex flex-none items-center gap-2 border-b border-border px-5 py-3">
											<span className="text-lead text-foreground">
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
										<Tabs
											value={tab}
											onValueChange={(v) => setTab(v as InspectorTab)}
											className="min-h-0 flex-1"
										>
											<TabsList aria-label="检查器页签" className="gap-0 border-b-0 px-5">
												{INSPECTOR_TABS.map((t) => (
													<TabsTrigger key={t.id} value={t.id}>
														{t.label}
													</TabsTrigger>
												))}
											</TabsList>
											<TabsContent
												value="run"
												className="min-h-0 flex-1 overflow-auto px-5 py-3 text-body text-ink-subtle"
											>
												{summary && failed && error && (
													<div
														data-testid="failure-area"
														className="mb-3 flex flex-col gap-2 rounded-lg border border-danger/40 bg-danger-bg/30 p-3"
													>
														<div className="flex flex-wrap items-center gap-2">
															<StatusPill kind="danger">失败</StatusPill>
															<span className="min-w-0 text-meta font-medium text-foreground">
																失败于{" "}
																<UntrustedText
																	text={summary.node.display_name ?? summary.node.node_id}
																/>
															</span>
															{summary.node.attempts.length > 0 && (
																<span className="text-caption text-muted-foreground">
																	共尝试 {summary.node.attempts.length} 次
																</span>
															)}
														</div>
														<div className="flex flex-wrap items-center gap-2">
															<StatusPill kind="danger">
																<UntrustedText text={errorKind} />
															</StatusPill>
														</div>
														<div className="whitespace-pre-wrap break-words text-meta text-foreground">
															<UntrustedText text={errorMessage} />
														</div>
													</div>
												)}
												{summary ? (
													<>
														<p className="m-0 text-meta text-muted-foreground">
															Agent：{summary.node.agent ?? "—"} · 尝试{" "}
															{summary.node.attempts.length} 次
														</p>
														<div
															data-testid="inspector-attempts"
															className="mt-3 flex flex-col gap-2"
														>
															{summary.node.attempts.length === 0 ? (
																<p className="m-0 text-meta text-muted-foreground">
																	{noAttempt(summary.node)}
																</p>
															) : (
																summary.node.attempts.map((a) => {
																	const status = nodeStatusView(a.status);
																	const attemptError = a.error?.message ?? "";
																	return (
																		<div
																			key={a.task_id}
																			className="rounded-lg border border-border p-2 text-meta"
																		>
																			<span className="font-semibold">
																				{attemptLabel(a.attempt)}
																			</span>
																			<span className="ml-2">
																				<StatusPill kind={status.kind}>{status.label}</StatusPill>
																			</span>
																			{attemptError && (
																				<div className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">
																					<UntrustedText text={attemptError} />
																				</div>
																			)}
																		</div>
																	);
																})
															)}
														</div>
														{lastAttempt && (
															<div className="mt-3" data-testid="inspector-actions">
																<ActionsTab
																	key={summary.node.attempts.at(-1)?.task_id}
																	node={summary.node}
																	attempt={lastAttempt}
																	day={run.started_at}
																	filter={actionFilter}
																	onFilter={setActionFilter}
																	compactEmpty
																	onLocate={(at) =>
																		navigate(
																			runMonitorLink(run.id, {
																				view: "detail",
																				node: selectedId ?? undefined,
																				tab: "logs",
																				at: new Date(at).toISOString(),
																			}),
																		)
																	}
																/>
															</div>
														)}
													</>
												) : (
													<p className="m-0 text-meta text-muted-foreground">
														运行 #{shortId(run.id)} · {model.capsule.label}
													</p>
												)}
											</TabsContent>
											<TabsContent
												value="io"
												className="min-h-0 flex-1 overflow-auto px-5 py-3 text-body text-ink-subtle"
											>
												<IoTab
													node={summary?.node}
													attempt={summary?.node.attempts.at(-1)}
													doc={doc}
												/>
												{lastAttempt ? (
													<div className="mt-4" data-testid="inspector-artifacts">
														<h3 className="m-0 mb-2 text-meta font-medium text-foreground">产物</h3>
														<ArtifactsTab attempt={lastAttempt} />
													</div>
												) : null}
											</TabsContent>
										</Tabs>
										<div className="flex flex-none gap-2 border-t border-border px-5 py-3">
											{failed && summary && error ? (
												<>
													<Button
														type="button"
														variant="default"
														className="h-9 flex-1"
														onClick={() => void navigator.clipboard?.writeText(errorDetail)}
													>
														{ACTION.copyErrorDetails}
													</Button>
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
													<Button
														type="button"
														variant="default"
														className="h-9 flex-1"
														onClick={() => focusDrawer()}
													>
														查看节点日志
													</Button>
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
							</FlowCanvas>
						</div>
						<div ref={drawer} className="flex-none bg-popover">
							<RunLogDrawer
								run={run}
								scope={logScope}
								nodeId={selectedId ?? undefined}
								subtitle={drawerSubtitle}
								emptyText={phase === "queued" ? "尚无新日志" : undefined}
								docked
							/>
						</div>
					</ReactFlowProvider>
				) : (
					<output
						aria-label={MESSAGE.loading}
						className="absolute inset-0 grid place-items-center text-body text-muted-foreground"
					>
						{MESSAGE.loading}
					</output>
				)}
			</div>
		</>
	);
}
