import type { RunningTaskView } from "@sfly/schema";
import type { CurrentActivity } from "#/actions/current-activity";
import { type HostTaskUsageView, taskUsage } from "#/agents/host-view";
import { Elapsed } from "#/components/elapsed";
import { SlotCell } from "#/components/slot-cell";
import { NODE_ACTIONS } from "#/lib/copy";
import { Truncate } from "@/components/ui/truncate";
import { slotContent } from "./slot-content";

/**
 * Agent 管理页的槽位格：`SlotCell` 加上这个任务此刻在做什么（`正在 保持 4 小时 · 1h 43m`，没有动作时是
 * 进度的说明），以及主机快照里这一次尝试的进程占用（#287；没有这一项时不画，不写 0）。
 * 格子的可访问名称写出节点、场景和正在做的动作。关注项不在槽位格里，在运行监控概览里（#819）。
 */
export function TaskSlot({ task, usage }: { task: RunningTaskView; usage?: HostTaskUsageView }) {
	const content = slotContent(task);
	const usageView = taskUsage(usage);
	return (
		<SlotCell task={task} summary={content.summary}>
			{content.activity && <ActivityRow activity={content.activity} />}
			{usageView && <UsageRow usage={usageView} />}
		</SlotCell>
	);
}

/** 这一次尝试的占用：整机 CPU（所有核的平均）、内存、进程数；还没有两个采样点时 CPU 写「待下次采样」。 */
function UsageRow({ usage }: { usage: { text: string; ariaLabel: string } }) {
	return (
		<div
			data-testid="slot-usage"
			role="note"
			aria-label={usage.ariaLabel}
			className="mt-2 flex min-w-0 items-center gap-2 rounded-sm bg-surface-inset px-2 py-1 text-meta"
		>
			<Truncate className="font-mono text-ink-subtle">{usage.text}</Truncate>
		</div>
	);
}

/**
 * 「正在」那一行：动作的名称和已持续多久（按控制面时间每秒走一次）；没有动作时只写进度的说明，没有时长。
 * 读屏用户在格子的可访问名称里读到「正在做 X」，这一行不再单独播报。
 */
function ActivityRow({ activity }: { activity: CurrentActivity }) {
	return (
		<div
			data-testid="slot-activity"
			// 槽位卡 r-lg 16、左右内边距 12：内嵌行按同心公式取 max(4, 16 − 12) = 4（rounded-sm）。
			className="mt-2 flex min-w-0 items-center gap-2 rounded-sm bg-surface-inset px-2 py-1 text-meta"
		>
			{activity.kind === "action" ? (
				<>
					<span className="flex-none text-muted-foreground">{NODE_ACTIONS.doingNow}</span>
					<Truncate untrusted className="text-foreground">
						{activity.name}
					</Truncate>
					<Elapsed
						since={activity.startedAt}
						className="ml-auto flex-none pl-2 font-mono text-muted-foreground"
					/>
				</>
			) : (
				<Truncate untrusted className="text-foreground">
					{activity.message}
				</Truncate>
			)}
		</div>
	);
}
