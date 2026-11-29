// 历史运行的后台迁移（`history-runs.ts`）里改写库内容的几块：动作和指标。名称、标签打码之后可能和同一个任务里另一个重名，
// 各自处理：动作按名称的计数合在一起，指标的序列在标签值后面加序号区分开（两个序列的数据点不合并）。

import { MAX_LABEL_VALUE_CHARS } from "@sfly/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { maskedAction, maskedFields as maskedActionFields } from "../actions/action-text.js";
import type { Tx } from "../db/database.js";
import { metricSeries, taskActionNames, taskActionSummaries, taskActions } from "../db/schema.js";
import type { SecretSet } from "../logs/secrets.js";

export const textOrNull = (value: string | null, secrets: SecretSet) =>
	value === null ? null : secrets.mask(value);

// 动作的字段连键一起打码，和读取时（`maskedFields`）是同一个函数：两个键打码之后相同时留后写的那个值，和写入时（`mergeFields`）一样。
const maskedFields = (fields: Record<string, string> | null, secrets: SecretSet) =>
	fields && maskedActionFields(fields, secrets);

export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** 这些任务的动作摘要、明细、按名称的计数打一遍码。名称打码之后重名的计数合在一起。 */
export async function maskActions(tx: Tx, taskIds: string[], secrets: SecretSet): Promise<void> {
	const summaries = await tx
		.select()
		.from(taskActionSummaries)
		.where(inArray(taskActionSummaries.taskId, taskIds));
	for (const s of summaries) {
		// 和读取时再打一遍码（`maskedSummary`）是同样的几处：名称、正在做的、最近结束的、最近失败的动作；计数不动。
		const summary = {
			...s.summary,
			names: s.summary.names.map((n) => ({ ...n, name: secrets.mask(n.name) })),
			running: s.summary.running.map((a) => maskedAction(a, secrets)),
			recent: s.summary.recent.map((a) => maskedAction(a, secrets)),
			recent_failed: s.summary.recent_failed.map((a) => maskedAction(a, secrets)),
		};
		const currentAction = s.currentAction && {
			...s.currentAction,
			name: secrets.mask(s.currentAction.name),
		};
		if (!same(summary, s.summary) || !same(currentAction, s.currentAction)) {
			await tx
				.update(taskActionSummaries)
				.set({ summary, currentAction })
				.where(eq(taskActionSummaries.taskId, s.taskId));
		}
	}
	const actions = await tx
		.select({
			taskId: taskActions.taskId,
			id: taskActions.id,
			name: taskActions.name,
			fields: taskActions.fields,
			noted: taskActions.noted,
			reason: taskActions.reason,
		})
		.from(taskActions)
		.where(inArray(taskActions.taskId, taskIds));
	for (const a of actions) {
		const next = {
			name: secrets.mask(a.name),
			fields: maskedFields(a.fields, secrets) ?? {},
			noted: maskedFields(a.noted, secrets),
			reason: textOrNull(a.reason, secrets),
		};
		const { taskId, id, ...before } = a;
		if (!same(next, before)) {
			await tx
				.update(taskActions)
				.set(next)
				.where(and(eq(taskActions.taskId, taskId), eq(taskActions.id, id)));
		}
	}
	const names = await tx
		.select()
		.from(taskActionNames)
		.where(inArray(taskActionNames.taskId, taskIds));
	const touched = new Set(
		names.filter((n) => secrets.mask(n.name) !== n.name).map((n) => n.taskId),
	);
	for (const taskId of touched) {
		const merged = new Map<string, (typeof names)[number]>();
		for (const n of names.filter((row) => row.taskId === taskId)) {
			const name = secrets.mask(n.name);
			const prev = merged.get(name);
			merged.set(
				name,
				prev
					? {
							...prev,
							stored: prev.stored + n.stored,
							dropped: prev.dropped + n.dropped,
							droppedFrom: earliest(prev.droppedFrom, n.droppedFrom),
							agentDroppedFrom: earliest(prev.agentDroppedFrom, n.agentDroppedFrom),
						}
					: { ...n, name },
			);
		}
		await tx.delete(taskActionNames).where(eq(taskActionNames.taskId, taskId));
		await tx.insert(taskActionNames).values([...merged.values()]);
	}
}

const earliest = (a: Date | null, b: Date | null) =>
	a === null ? b : b === null ? a : a < b ? a : b;

/** 标签的规范写法（键排序）：比较两个序列的标签是不是同一组。 */
const labelKey = (labels: Record<string, string>) =>
	JSON.stringify(
		Object.keys(labels)
			.sort()
			.map((k) => [k, labels[k]]),
	);

/** 标签值的上限按码点数（和写入时的检查 `metrics/labels.ts` 一样）：超过的截掉前面的内容，`tail` 一定留下。 */
const fitLabel = (value: string, tail: string) => {
	const chars = [...value];
	const room = MAX_LABEL_VALUE_CHARS - [...tail].length;
	return chars.length > room ? chars.slice(0, room).join("") + tail : value + tail;
};

/**
 * 这些任务的指标序列：标签的值打一遍码，摘要（`metric_series`）和原始段（`metric_segments`）一起改。标签组合两张表都读：保留期按运行
 * 删摘要（`purgeRunMetrics`）之后，原始段要等所在的分区过期才删，这期间有段没有摘要行。
 *
 * 打码改过的值不超过标签值的上限（{@link MAX_LABEL_VALUE_CHARS}），超了截掉多出的。打码之后（含截断）和同一个任务、同一个指标的另一个
 * 序列标签相同时，在这个序列**打码改过的**标签值后面加「#2」「#3」……区分开（没改的值不动，按它筛选照样筛得到；不合并两个序列的数据点，
 * 和写入路径合并不同：历史的原始段时间可能重叠，合并要解码重排）。后缀会透露同一组里原来有几个不同的 secret 值，不透露值本身。
 *
 * 改名分两步：打码不是幂等的，一个序列打码之后的标签可能正好是另一个序列现在的标签、而那个序列自己也要改，一步改会撞上还没挪走的
 * 主键。先挪到临时标签，再挪到最终的。临时标签和最终标签一样是对着这一组算出来的：不在这一组现有的标签里，也不在任何最终标签里；
 * 不靠「某个键没人用」的假设。读的时候按标签排序，谁拿到哪个序号是确定的。整个在调用方的事务里：失败就回滚，下次从原文重新算。
 */
export async function maskMetrics(tx: Tx, taskIds: string[], secrets: SecretSet): Promise<void> {
	const { rows: series } = await tx.execute<{
		task_id: string;
		metric: string;
		labels: Record<string, string>;
	}>(sql`select task_id, metric, labels from (
			select task_id, metric, labels from metric_series where task_id = any(${sql.param(taskIds)}::uuid[])
			union
			select task_id, metric, labels from metric_segments where task_id = any(${sql.param(taskIds)}::uuid[])
		) s order by task_id, metric, labels::text`);
	const groups = new Map<string, typeof series>();
	for (const s of series) {
		const key = `${s.task_id}/${s.metric}`;
		groups.set(key, [...(groups.get(key) ?? []), s]);
	}
	const renames: Array<{
		taskId: string;
		metric: string;
		from: Record<string, string>;
		temp: Record<string, string>;
		to: Record<string, string>;
	}> = [];
	for (const group of groups.values()) {
		const masked = group.map((s) => {
			const at = (n: number) =>
				Object.fromEntries(
					Object.entries(s.labels).map(([k, v]) => {
						const m = secrets.mask(v);
						return [k, m === v ? v : fitLabel(m, n === 1 ? "" : `#${n}`)];
					}),
				);
			return { ...s, at, to: at(1) };
		});
		if (masked.every((m) => same(m.to, m.labels))) continue;
		const occupied = new Set(group.map((s) => labelKey(s.labels)));
		const taken = new Set<string>();
		// 没变的序列先占住自己的标签，变了的往后排。
		for (const m of masked) if (same(m.to, m.labels)) taken.add(labelKey(m.to));
		const moving: Array<Omit<(typeof renames)[number], "temp">> = [];
		for (const m of masked) {
			if (same(m.to, m.labels)) continue;
			let to = m.to;
			for (let n = 2; taken.has(labelKey(to)); n++) to = m.at(n);
			taken.add(labelKey(to));
			occupied.add(labelKey(to));
			moving.push({ taskId: m.task_id, metric: m.metric, from: m.labels, to });
		}
		let c = 0;
		for (const r of moving) {
			let temp: Record<string, string>;
			do temp = { "sfly-migrating": String(c++) };
			while (occupied.has(labelKey(temp)));
			occupied.add(labelKey(temp));
			renames.push({ ...r, temp });
		}
	}
	const move = async (
		from: Record<string, string>,
		to: Record<string, string>,
		r: (typeof renames)[number],
	) => {
		await tx
			.update(metricSeries)
			.set({ labels: to })
			.where(
				and(
					eq(metricSeries.taskId, r.taskId),
					eq(metricSeries.metric, r.metric),
					sql`${metricSeries.labels} = ${JSON.stringify(from)}::jsonb`,
				),
			);
		await tx.execute(
			sql`update metric_segments set labels = ${JSON.stringify(to)}::jsonb
				where task_id = ${r.taskId} and metric = ${r.metric} and labels = ${JSON.stringify(from)}::jsonb`,
		);
	};
	for (const r of renames) await move(r.from, r.temp, r);
	for (const r of renames) await move(r.temp, r.to, r);
}
