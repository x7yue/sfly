import type { AgentView } from "@sfly/schema";
import { hostPanel, type Reading, type SnapshotNote, type Tone } from "#/agents/host-view";
import { Elapsed } from "#/components/elapsed";
import { UntrustedParts } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { Truncate } from "@/components/ui/truncate";

/**
 * Agent 管理页的机架面板里、头部下面的一条主机读数（#287）：主机、整机 CPU、内存、每块磁盘的最后一次快照，
 * 行尾是收到这份快照的时刻。内容、状态和文案都在 `host-view.ts`；这里只按语气给颜色、拼 DOM。
 *
 * 三种「没有数据」在 DOM 上可区分（`data-state`）：`never` 只有一句「主机 还没有收到过快照」；
 * `partial` 里没采到的那一项写「— 这轮没采到」；过期（`data-stale`）是独立的，值照常显示，行尾加「已过期」。
 */
export function HostReadings({ agent }: { agent: AgentView }) {
	const view = hostPanel(agent.host, {
		measuredAt: agent.host_measured_at,
		stale: agent.host_stale,
	});
	return (
		<div
			data-slot="host-readings"
			data-state={view.state}
			data-stale={view.snapshot?.stale || undefined}
			className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1 border-b border-border px-4 py-2 text-meta"
		>
			{view.readings.map((reading) => (
				<ReadingItem key={reading.key} reading={reading} />
			))}
			{view.snapshot !== null && <SnapshotTime note={view.snapshot} />}
		</div>
	);
}

/** 一项读数：左边是标签（三级文字），右边是值（等宽）；值太长时截断、悬停看全文，不撑破整行。 */
const TONE_CLASS: Record<Tone, string> = {
	normal: "text-ink-subtle",
	muted: "text-muted-foreground",
	warn: "text-warn",
};

function ReadingItem({ reading }: { reading: Reading }) {
	return (
		<span data-reading={reading.key} className="flex min-w-0 max-w-full items-baseline gap-1.5">
			<span className="flex-none text-muted-foreground">
				<UntrustedParts parts={reading.label} />
			</span>
			<Truncate parts={reading.value} className={cn("font-mono", TONE_CLASS[reading.tone])} />
		</span>
	);
}

/** 行尾的「快照 N 前」：`Elapsed` 按控制面时间每秒走一次；过期时加 warn 的一段，悬停说明为什么算过期。 */
function SnapshotTime({ note }: { note: SnapshotNote }) {
	return (
		<span className="ml-auto flex-none text-muted-foreground" title={note.title ?? undefined}>
			快照 <Elapsed since={note.measuredAt} className="font-mono text-ink-subtle" /> 前
			{note.stale && <span className="text-warn"> · 已过期</span>}
		</span>
	);
}
