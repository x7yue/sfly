import type { SecretMigrationView } from "@sfly/schema";
import { Link } from "@tanstack/react-router";
import { DataTable, dataColumns } from "#/components/data-table";
import { STATUS, StatusPill } from "#/components/status";
import { cn } from "#/lib/cn";
import { formatDateTime } from "#/lib/format";
import { INLINE_LINK } from "#/lib/inline-link";
import { runMonitorLink } from "#/monitor/run-link";

/** 进度每 10 秒刷新一次：后台每分钟做一轮。 */
export const REFRESH_MS = 10_000;

/** 迁移是否已经全部处理完：没有待处理、在跑或等 Agent 交还的运行。 */
export function migrationDone(data: SecretMigrationView): boolean {
	return data.pending === 0 && data.running === 0 && data.held === 0;
}

/** 迁移面板标题旁的状态胶囊：全部处理完是「已完成」(ok)，否则是「进行中」(running)。 */
export function MigrationStatusPill({ data }: { data: SecretMigrationView }) {
	const done = migrationDone(data);
	return <StatusPill kind={done ? "ok" : "running"}>{done ? "已完成" : "进行中"}</StatusPill>;
}

interface MigrationStat {
	label: string;
	value: string;
	detail: string;
	/** 数值需要提醒时的文字色（`STATUS` 里的色值类，不手写状态色）。 */
	tone?: string;
}

/** 五格统计：已是写入时打码、等着处理、还在跑、在等 Agent 交还、处理失败。 */
function migrationStats(data: SecretMigrationView): MigrationStat[] {
	const failures = data.failed_runs === 0 ? "" : `（合计 ${data.failures} 次）`;
	return [
		{
			label: "已是写入时打码",
			value: String(data.migrated),
			detail: "升级之后的新运行和已经处理完的",
		},
		{
			label: "等着处理",
			value: String(data.pending),
			detail: "已结束、每次尝试都离手，后台每分钟做一批",
		},
		{
			label: "还在跑",
			value: String(data.running),
			detail: "结束、每次尝试都离手之后才做",
		},
		{
			label: "在等 Agent 交还",
			value: String(data.held),
			detail: "已结束，但有尝试还在 Agent 手上：等那台 Agent 重连或结果被确认（见下表）",
			tone: data.held > 0 ? STATUS.warn.text : undefined,
		},
		{
			label: "处理失败",
			value: String(data.failed_runs),
			detail: `控制面这次启动以来失败过、还没成功的；每一轮都会再试${failures}`,
			tone: data.failed_runs > 0 ? STATUS.danger.text : undefined,
		},
	];
}

/** 迁移面板里的进度：状态句、五格统计、在等哪些 Agent、最近一次失败。 */
export function MigrationProgress({ data }: { data: SecretMigrationView }) {
	const done = migrationDone(data);
	return (
		<div className="p-5" data-migration-panel="">
			<p
				className="m-0 mb-4 text-body text-foreground"
				data-migration-state={done ? "done" : "running"}
			>
				{done ? "全部处理完了。" : "还没处理完。"}
			</p>
			<dl className="m-0 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
				{migrationStats(data).map((stat) => (
					<div
						key={stat.label}
						className="flex flex-col gap-1 rounded-lg border border-border bg-secondary p-3.5"
					>
						<dt className="text-caption text-ink-subtle">{stat.label}</dt>
						<dd className={cn("m-0 font-mono text-hero text-foreground", stat.tone)}>
							{stat.value}
						</dd>
						<dd className="m-0 text-caption text-muted-foreground">{stat.detail}</dd>
					</div>
				))}
			</dl>
			{data.held_by.length > 0 && <HeldBy agents={data.held_by} />}
			{data.last_failure && (
				<div className="mt-4 text-body text-ink-subtle">
					<span>最近一次失败（{formatDateTime(data.last_failure.at)}）：运行 </span>
					<Link
						{...runMonitorLink(data.last_failure.run_id, {})}
						className={`${INLINE_LINK} font-mono`}
					>
						{data.last_failure.run_id}
					</Link>
					<span>，{data.last_failure.reason}</span>
				</div>
			)}
		</div>
	);
}

type HeldAgent = SecretMigrationView["held_by"][number];

const heldColumns = dataColumns<HeldAgent>((col) => [
	col.display({ id: "project", header: "项目", cell: ({ row }) => row.original.project }),
	col.display({
		id: "agent",
		header: "Agent",
		cell: ({ row }) => row.original.agent,
		meta: { className: "font-mono", width: "grow" },
	}),
	col.display({
		id: "runs",
		header: "挡住的运行",
		cell: ({ row }) => row.original.runs,
		meta: { className: "text-right font-mono", width: "fit" },
	}),
	col.display({
		id: "online",
		header: "在线",
		cell: ({ row }) =>
			row.original.online ? (
				<StatusPill kind="ok">在线</StatusPill>
			) : (
				<StatusPill kind="skipped">不在线</StatusPill>
			),
		meta: { width: "fit" },
	}),
	col.display({
		id: "last_seen",
		header: "最后连着",
		cell: ({ row }) =>
			row.original.last_seen_at ? formatDateTime(row.original.last_seen_at) : "没有记录",
		meta: { className: "font-mono text-mono-sm text-muted-foreground", width: "fit" },
	}),
]);

/**
 * 「在等 Agent 交还」的运行在等哪些 Agent。一直不重连的 Agent 挡住的运行一直等不到：停用、吊销凭据都不能证明它交还了尝试（恢复之后
 * 它会接着上报），所以只列出来，让平台管理员知道卡在哪里。
 */
export function HeldBy({ agents }: { agents: HeldAgent[] }) {
	return (
		<div className="mt-5">
			<h2 className="m-0 text-lead text-foreground">在等哪些 Agent 交还</h2>
			<p className="m-0 mt-1 mb-3 text-body text-ink-subtle">
				这些 Agent 重连之后，它们挡住的运行才能处理；一直不重连的就一直等着。
			</p>
			<DataTable
				aria-label="在等哪些 Agent 交还"
				columns={heldColumns}
				data={agents}
				rowKey={(a) => `${a.project}/${a.agent}`}
			/>
			<p className="m-0 mt-2 text-caption text-muted-foreground">
				最后连着：Agent 最近一次上报心跳的时间。
			</p>
		</div>
	);
}
