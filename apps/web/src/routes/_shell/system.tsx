import { adminApi, type SecretMigrationView } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { LockKeyholeIcon } from "lucide-react";
import { DataTable, dataColumns } from "#/components/data-table";
import { EmptyState, QueryView } from "#/components/feedback/states";
import { Page, PageHeader, Panel, SectionHeading } from "#/components/page";
import { apiQuery } from "#/lib/api";
import { PAGE } from "#/lib/copy";
import { formatDateTime } from "#/lib/format";
import { useIdentity } from "#/lib/identity";
import { INLINE_LINK } from "#/lib/inline-link";
import { runMonitorLink } from "#/monitor/run-link";

export const Route = createFileRoute("/_shell/system")({
	staticData: { crumb: PAGE.system },
	component: SystemInfoPage,
});

/** 进度每 10 秒刷新一次：后台每分钟做一轮。 */
const REFRESH_MS = 10_000;

/**
 * 账号菜单里的「系统信息」页（只给平台管理员：别人直接打开地址只看到「没有权限」、不请求接口；接口同样只认平台管理员的登录）：整个部署的状态，不属于任何项目。
 * 现在只有一块：之前的运行改成写入时打码的进度（#503，后台迁移，`GET /admin/secret-migration`）。
 */
function SystemInfoPage() {
	const identity = useIdentity();
	// 和账号菜单里的入口同一个判断：不是平台管理员（或还不知道是谁）时不渲染进度、不请求接口（接口同样只认平台管理员）。
	const admin = identity.status === "user" && identity.user.is_platform_admin;
	return (
		<Page>
			<PageHeader title={PAGE.system} description="整个部署的状态，只有平台管理员能看" />
			{admin ? (
				<MigrationSection />
			) : identity.status === "unknown" ? null : (
				<Panel>
					<EmptyState
						icon={<LockKeyholeIcon />}
						title="没有权限"
						description="系统信息只有平台管理员能看。需要的话请平台管理员查看。"
					/>
				</Panel>
			)}
		</Page>
	);
}

function MigrationSection() {
	const progress = useQuery({
		...apiQuery(adminApi.secretMigration),
		refetchInterval: REFRESH_MS,
	});
	return (
		<>
			<SectionHeading level={2}>历史运行的 secret 值改成写入时打码</SectionHeading>
			<p className="m-0 mb-4 text-body text-fg-2">
				升级之前的运行在库里和日志文件里留着 secret
				参数的原值，读取时才打码。控制面在后台把它们逐个改成写入时打码：已结束、每次尝试都离开了
				Agent 之手的运行才处理，处理完库里和日志文件里只剩掩码。不影响新运行，也不需要停机。
			</p>
			<Panel>
				<QueryView
					query={progress}
					loading={<p className="m-0 p-4 text-body text-fg-3">正在读取进度…</p>}
					errorTitle="无法加载迁移进度"
				>
					{(data) => <MigrationProgress data={data} />}
				</QueryView>
			</Panel>
		</>
	);
}

function MigrationProgress({ data }: { data: SecretMigrationView }) {
	const done = data.pending === 0 && data.running === 0 && data.held === 0;
	const rows: Array<[string, string, string]> = [
		["已是写入时打码", String(data.migrated), "升级之后的新运行和已经处理完的"],
		["等着处理", String(data.pending), "已结束、每次尝试都离手，后台每分钟做一批"],
		["还在跑", String(data.running), "结束、每次尝试都离手之后才做"],
		[
			"在等 Agent 交还",
			String(data.held),
			"已结束，但有尝试还在 Agent 手上：等那台 Agent 重连或结果被确认（见下表）",
		],
		[
			"处理失败",
			data.failed_runs === 0 ? "0" : `${data.failed_runs} 个运行，合计 ${data.failures} 次`,
			"控制面这次启动以来失败过、还没成功的；每一轮都会再试",
		],
	];
	return (
		<div className="p-4">
			<p className="m-0 mb-3 text-body text-fg-1" data-migration-state={done ? "done" : "running"}>
				{done ? "全部处理完了。" : "还没处理完。"}
			</p>
			<dl className="m-0 grid grid-cols-[max-content_max-content_1fr] gap-x-6 gap-y-2 text-body">
				{rows.map(([label, value, note]) => (
					<div key={label} className="contents">
						<dt className="text-fg-2">{label}</dt>
						<dd className="m-0 font-mono text-fg-1">{value}</dd>
						<dd className="m-0 text-fg-3">{note}</dd>
					</div>
				))}
			</dl>
			{data.held_by.length > 0 && <HeldBy agents={data.held_by} />}
			{data.last_failure && (
				<div className="mt-4 text-body text-fg-2">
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
		cell: ({ row }) => (row.original.online ? "在线" : "不在线"),
		meta: { width: "fit" },
	}),
	col.display({
		id: "last_seen",
		header: "最后连着",
		cell: ({ row }) =>
			row.original.last_seen_at ? formatDateTime(row.original.last_seen_at) : "没有记录",
		meta: { width: "fit" },
	}),
]);

/**
 * 「在等 Agent 交还」的运行在等哪些 Agent。一直不重连的 Agent 挡住的运行一直等不到：停用、吊销凭据都不能证明它交还了尝试（恢复之后
 * 它会接着上报），所以只列出来，让平台管理员知道卡在哪里。
 */
function HeldBy({ agents }: { agents: HeldAgent[] }) {
	return (
		<div className="mt-4">
			<p className="m-0 mb-2 text-body text-fg-2">
				这些 Agent 重连之后，它们挡住的运行才能处理；一直不重连的就一直等着。
			</p>
			<DataTable
				aria-label="在等哪些 Agent 交还"
				columns={heldColumns}
				data={agents}
				rowKey={(a) => `${a.project}/${a.agent}`}
			/>
		</div>
	);
}
