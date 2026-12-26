import type { AgentView } from "@sfly/schema";
import type { ReactNode, Ref } from "react";
import {
	AGENTS_EMPTY,
	AGENTS_TABLE,
	AGENTS_TITLE,
	type AgentSlotRow,
	agentKpiCards,
	agentSlotRows,
	agentsHeaderSubtitle,
	type EmptyBayRow as EmptyBayRowModel,
	emptyBayRows,
	emptyStateDescription,
} from "#/agents/agents-model";
import { ConnectPanel } from "#/agents/ConnectPanel";
import { EmptyState, ErrorState, RackSkeleton } from "#/components/feedback/states";
import { Page, PageHeader, Panel } from "#/components/page";
import { StatusCapsule, StatusDot } from "#/components/status";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { MESSAGE, TERM } from "#/lib/copy";
import { Button } from "@/components/ui/button";
import { PlusIcon, ServerIcon } from "@/components/ui/icon";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";

export interface AgentsViewProps {
	project: string;
	canAdmin: boolean;
	/** 接入命令（真实 install.sh 命令，名字是占位 <名称>）。 */
	command: string;
	nowMs: number;
	/** undefined 是加载中（或还没数据）；有错时看 error。 */
	agents?: readonly AgentView[] | undefined;
	error?: unknown;
	onRetry?: () => void;
	/** 打开「接入一个新的 Agent」弹窗（页头主按钮、空机位行「接入」共用；只有管理员看得到入口）。 */
	onConnect: () => void;
	/** 页头主按钮的 ref：接入弹窗关掉后焦点回到它。 */
	connectButtonRef?: Ref<HTMLButtonElement> | undefined;
	/** 被拒绝连接的 Agent 横幅（RejectedAgents），保留在页头下方、槽位表上方。 */
	rejected?: ReactNode;
	/** 下方每台 Agent 的机架面板（AgentRack）：读数、槽位格、凭据 / 停用 / 注销 / 立即更新入口。 */
	details?: ReactNode;
}

/**
 * 04-E Agent 管理：页头（唯一 accent 主按钮「接入 Agent」）+ KPI 4 卡 + 槽位表（含空机位行），
 * 下方是每台 Agent 的机架面板（行内「详情 / 排查」跳到它；1920 宽下两列网格）。三步接入说明只在 0-Agent 空态里内联；
 * 有 Agent 时接入入口只有页头的「接入 Agent」弹窗。数据请求在路由里，这里只摆布 model 算好的东西。
 */
export function AgentsView({
	project,
	canAdmin,
	command,
	nowMs,
	agents,
	error,
	onRetry,
	onConnect,
	connectButtonRef,
	rejected,
	details,
}: AgentsViewProps) {
	const hasData = agents !== undefined;
	return (
		<Page>
			<PageHeader
				title={AGENTS_TITLE}
				description={
					hasData ? <UntrustedParts parts={agentsHeaderSubtitle(project, agents)} /> : undefined
				}
				actions={
					canAdmin ? (
						<Button ref={connectButtonRef} variant="primary" onClick={onConnect}>
							<PlusIcon />
							接入 Agent
						</Button>
					) : undefined
				}
			/>
			{rejected}
			{error !== undefined ? (
				<Panel>
					<ErrorState title={MESSAGE.loadFailed(TERM.agent)} error={error} onRetry={onRetry} />
				</Panel>
			) : !hasData ? (
				// 加载骨架不在面板里（e2e：骨架的祖先里没有 section）。
				<RackSkeleton />
			) : agents.length === 0 ? (
				<Panel>
					<EmptyState
						icon={<ServerIcon />}
						title={AGENTS_EMPTY.title}
						description={emptyStateDescription(canAdmin)}
					/>
					{/* 0-Agent 空态里内联三步接入说明：第 1 步带注册命令（整页只有这一份命令，不重复画）。 */}
					<ConnectPanel command={command} />
				</Panel>
			) : (
				<div className="flex flex-col gap-5">
					<KpiRow agents={agents} nowMs={nowMs} />
					<SlotTable agents={agents} nowMs={nowMs} canAdmin={canAdmin} onConnect={onConnect} />
					{details && (
						<div className="grid grid-cols-1 items-start gap-4 2xl:grid-cols-2">{details}</div>
					)}
				</div>
			)}
		</Page>
	);
}

function KpiRow({ agents, nowMs }: { agents: readonly AgentView[]; nowMs: number }) {
	const cards = agentKpiCards(agents, nowMs);
	return (
		<div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
			{cards.map((card) => (
				<div
					key={card.id}
					data-slot="kpi-card"
					data-kpi={card.id}
					data-pending={card.pending ? "true" : undefined}
					className="flex h-[112px] min-w-0 flex-col justify-between rounded-lg border border-border bg-card px-4 py-4"
				>
					<span className="text-meta text-ink-subtle">{card.label}</span>
					<div className="flex min-w-0 flex-col">
						<span className="font-mono text-hero text-foreground tabular-nums">{card.value}</span>
						<span className="truncate text-caption text-muted-foreground">
							<UntrustedParts parts={card.note} />
						</span>
					</div>
				</div>
			))}
		</div>
	);
}

function SlotTable({
	agents,
	nowMs,
	canAdmin,
	onConnect,
}: {
	agents: readonly AgentView[];
	nowMs: number;
	canAdmin: boolean;
	onConnect: () => void;
}) {
	const rows = agentSlotRows(agents, nowMs);
	const bays = emptyBayRows(agents.length);
	return (
		<Panel data-slot="agent-slot-table">
			<Table aria-label="Agent 槽位表" data-density={AGENTS_TABLE.density}>
				<TableHeader>
					<TableRow>
						<TableHead width="grow">Agent</TableHead>
						<TableHead width="fit">状态</TableHead>
						<TableHead width="fit">心跳</TableHead>
						<TableHead width="fit">槽位</TableHead>
						<TableHead width="fit">延迟</TableHead>
						<TableHead width="fit">版本</TableHead>
						<TableHead width="fit">操作</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{rows.map((row) => (
						<AgentRow key={row.name} row={row} />
					))}
					{bays.map((bay) => (
						<EmptyBayRow key={bay.bay} bay={bay} canAdmin={canAdmin} onConnect={onConnect} />
					))}
				</TableBody>
			</Table>
		</Panel>
	);
}

function AgentRow({ row }: { row: AgentSlotRow }) {
	return (
		<TableRow data-slot="agent-slot-row" data-agent={row.name}>
			<TableCell width="grow">
				<div className="flex min-w-0 flex-col">
					<span className="truncate font-mono text-mono font-medium text-foreground">
						<UntrustedText text={row.name} />
					</span>
					<span className="truncate font-mono text-mono-sm text-muted-foreground">
						<UntrustedText text={row.hostLine} />
					</span>
				</div>
			</TableCell>
			<TableCell width="fit">
				<StatusCapsule
					kind={row.status.kind}
					label={row.status.label}
					className={
						row.status.kind === "skipped"
							? "border border-border bg-secondary text-ink-subtle"
							: undefined
					}
				/>
			</TableCell>
			<TableCell width="fit">
				<span className="inline-flex items-center gap-2">
					<StatusDot kind={row.heartbeat.online ? "ok" : "skipped"} size="sm" />
					<span
						className={
							row.heartbeat.online
								? "font-mono text-mono text-ink-subtle tabular-nums"
								: "font-mono text-mono text-muted-foreground tabular-nums"
						}
					>
						{row.heartbeat.clock} · {row.heartbeat.ago}
					</span>
				</span>
			</TableCell>
			<TableCell width="fit">
				<SlotBar used={row.slots.used} total={row.slots.total} />
			</TableCell>
			<TableCell width="fit">
				<span className="font-mono text-mono text-muted-foreground">{row.latency}</span>
			</TableCell>
			<TableCell width="fit">
				<span className="font-mono text-mono-sm text-muted-foreground">
					<UntrustedText text={row.version} />
				</span>
			</TableCell>
			<TableCell width="fit">
				<a href={row.action.href} className="text-body text-primary no-underline hover:underline">
					{row.action.label}
				</a>
			</TableCell>
		</TableRow>
	);
}

/** 槽位 8 格（每格 12×12）+ `N/8` 数字：不靠颜色单独传意（数字同时写出占用）。 */
function SlotBar({ used, total, muted = false }: { used: number; total: number; muted?: boolean }) {
	const cells = Math.max(0, total);
	return (
		<span className="inline-flex items-center gap-2">
			<span
				role="img"
				aria-label={`槽位 ${used}/${cells}`}
				className="inline-flex items-center gap-1"
			>
				{Array.from({ length: cells }, (_, index) => (
					<span
						// biome-ignore lint/suspicious/noArrayIndexKey: 槽位格只有序号
						key={index}
						className={
							index < used
								? "size-3 flex-none rounded-sm bg-primary"
								: "size-3 flex-none rounded-sm border border-border bg-secondary"
						}
					/>
				))}
			</span>
			<span
				className={
					muted
						? "font-mono text-mono text-muted-foreground tabular-nums"
						: "font-mono text-mono text-foreground tabular-nums"
				}
			>
				{used}/{cells}
			</span>
		</span>
	);
}

function EmptyBayRow({
	bay,
	canAdmin,
	onConnect,
}: {
	bay: EmptyBayRowModel;
	canAdmin: boolean;
	onConnect: () => void;
}) {
	return (
		<TableRow data-slot="empty-bay-row" data-bay={bay.bay}>
			<TableCell width="grow">
				<div className="flex min-w-0 items-center gap-3">
					<span
						aria-hidden="true"
						className="grid size-6 flex-none place-items-center rounded-md border border-border bg-secondary text-muted-foreground"
					>
						<PlusIcon className="size-4" />
					</span>
					<span className="flex min-w-0 flex-col">
						<span className="truncate font-mono text-mono font-medium text-ink-subtle">
							{bay.name}
						</span>
						<span className="truncate text-caption text-muted-foreground">{bay.note}</span>
					</span>
				</div>
			</TableCell>
			<TableCell width="fit" className="text-body text-muted-foreground">
				—
			</TableCell>
			<TableCell width="fit" className="text-body text-muted-foreground">
				—
			</TableCell>
			<TableCell width="fit">
				<SlotBar used={0} total={bay.total} muted />
			</TableCell>
			<TableCell width="fit" className="text-body text-muted-foreground">
				—
			</TableCell>
			<TableCell width="fit" className="text-body text-muted-foreground">
				—
			</TableCell>
			<TableCell width="fit">
				{canAdmin ? (
					<Button size="sm" onClick={onConnect}>
						接入
					</Button>
				) : (
					<span className="text-body text-muted-foreground">—</span>
				)}
			</TableCell>
		</TableRow>
	);
}
