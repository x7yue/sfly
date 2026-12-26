import type { RunLogScope, RunView } from "@sfly/schema";
import { Link } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import { MESSAGE } from "#/lib/copy";
import { LogDrawerFrame } from "#/monitor/LogDrawerFrame";
import { LogList } from "#/monitor/LogList";
import { logDrawerHead } from "#/monitor/log-follow";
import { useLogTimeKind } from "#/monitor/log-time-kind";
import { runMonitorLink } from "#/monitor/run-link";
import { runLineKey } from "#/monitor/run-log-reader";
import { useRunLogs } from "#/monitor/use-run-logs";

const NO_LEVELS: readonly [] = [];

/**
 * 运行监控页左下角的日志抽屉（#1403 切片 2，02-A 的 720×280 玻璃面板）：
 * 真实日志走现有的 `useRunLogs`（先读最新一页，再接 SSE 推送，向上滚动加载更早的一页），列表复用 `LogList`：
 * 默认跟随末尾；上滚即停读，底部浮出胶囊「↑ 新增 N 行 · 回到最新」（日志区底部留 44，胶囊不遮最后一行）；
 * 点胶囊回到最新、恢复跟随。抽屉头右侧写「跟随末尾 / 已停读 · 新增 N 行」（logDrawerHead）。
 */
export function RunLogDrawer({
	run,
	scope,
	nodeId,
	subtitle,
	emptyText,
	docked = false,
}: {
	run: RunView;
	/** 选中节点的范围；不给时是整次运行全部节点的日志。 */
	scope: RunLogScope | undefined;
	/** 选中节点的 ID：抽屉头的「完整日志」跳到旧全屏监控的日志页签，带这个节点。 */
	nodeId?: string;
	subtitle: string;
	/** 没有任何日志时的说明（排队中是「尚无新日志」）。 */
	emptyText?: string;
	/** 停靠在画布下方占满整宽，不浮在画布上遮挡工具条和小地图。 */
	docked?: boolean;
}) {
	const logs = useRunLogs(run.id, scope, NO_LEVELS);
	const timeKind = useLogTimeKind();
	const [follow, setFollow] = useState({ following: true, unseen: 0 });
	const [marked, setMarked] = useState<string | null>(null);
	const [picked, setPicked] = useState<string | null>(null);
	const onPick = useCallback(() => setPicked(null), []);
	const head = logDrawerHead(follow);
	const empty = logs.lines.length === 0 && !logs.hasOlder;

	return (
		<LogDrawerFrame
			docked={docked}
			title="运行日志"
			subtitle={subtitle}
			status={
				<span className="flex items-center gap-2">
					<span data-testid="log-drawer-status" aria-live="polite">
						{head.text}
					</span>
					<Link
						{...runMonitorLink(run.id, { view: "detail", node: nodeId, tab: "logs" })}
						className="underline"
					>
						完整日志
					</Link>
				</span>
			}
		>
			{empty && logs.loaded ? (
				<p className="m-0 text-muted-foreground">
					{logs.expired ? MESSAGE.logsExpired : (emptyText ?? MESSAGE.logOutputPending)}
				</p>
			) : logs.loaded ? (
				<div className="h-full">
					<LogList
						lines={logs.lines}
						lineKey={runLineKey}
						paging={logs}
						marked={marked}
						onPick={(line) => {
							const key = runLineKey(line);
							const same = picked === key || marked === key;
							setMarked(same ? null : key);
							setPicked(same ? null : key);
							onPick();
						}}
						timeKind={timeKind}
						day={run.started_at}
						onFollow={setFollow}
					/>
				</div>
			) : (
				<p className="m-0 text-muted-foreground">{MESSAGE.loading}</p>
			)}
		</LogDrawerFrame>
	);
}
