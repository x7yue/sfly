// 历史运行的后台迁移（`history-runs.ts`）里改写库内容的几块：动作和指标。名称、标签打码之后可能和同一个任务里另一个重名，
// 各自处理：动作按名称的计数合在一起，指标的序列在标签值后面加序号区分开（两个序列的数据点不合并）。

import { and, eq, inArray, sql } from "drizzle-orm";
import { maskedAction } from "../actions/action-text.js";
import type { Tx } from "../db/database.js";
import { metricSeries, taskActionNames, taskActionSummaries, taskActions } from "../db/schema.js";
import type { SecretSet } from "../logs/secrets.js";

export const textOrNull = (value: string | null, secrets: SecretSet) =>
	value === null ? null : secrets.mask(value);

const maskedFields = (fields: Record<string, string> | null, secrets: SecretSet) =>
	fields &&
	Object.fromEntries(
		Object.entries(fields).map(([key, value]) => [secrets.mask(key), secrets.mask(value)]),
	);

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

/**
 * 这些任务的指标序列：标签的值打一遍码，摘要（`metric_series`）和原始段（`metric_segments`）一起改。打码之后和同一个任务、同一个指标的
 * 另一个序列标签相同时，在这个序列的每个标签值后面加「#2」「#3」……区分开（不合并两个序列的数据点）。先改成带临时键的标签再改成最终的，
 * 中途不会撞上还没改的序列的主键。
 */
export async function maskMetrics(tx: Tx, taskIds: string[], secrets: SecretSet): Promise<void> {
	const series = await tx
		.select({
			taskId: metricSeries.taskId,
			metric: metricSeries.metric,
			labels: metricSeries.labels,
		})
		.from(metricSeries)
		.where(inArray(metricSeries.taskId, taskIds));
	const groups = new Map<string, typeof series>();
	for (const s of series) {
		const key = `${s.taskId}/${s.metric}`;
		groups.set(key, [...(groups.get(key) ?? []), s]);
	}
	const renames: Array<{
		taskId: string;
		metric: string;
		from: Record<string, string>;
		to: Record<string, string>;
	}> = [];
	for (const group of groups.values()) {
		const masked = group.map((s) => ({
			...s,
			to: Object.fromEntries(Object.entries(s.labels).map(([k, v]) => [k, secrets.mask(v)])),
		}));
		if (masked.every((m) => same(m.to, m.labels))) continue;
		const taken = new Set<string>();
		// 没变的序列先占住自己的标签，变了的往后排。
		for (const m of masked) if (same(m.to, m.labels)) taken.add(labelKey(m.to));
		for (const m of masked) {
			if (same(m.to, m.labels)) continue;
			let to = m.to;
			for (let n = 2; taken.has(labelKey(to)); n++) {
				to = Object.fromEntries(Object.entries(m.to).map(([k, v]) => [k, `${v}#${n}`]));
			}
			taken.add(labelKey(to));
			renames.push({ taskId: m.taskId, metric: m.metric, from: m.labels, to });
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
	// 两步：先挪到带临时键的标签（不会和任何现有的序列撞），再挪到最终的。
	const temp = (i: number) => ({ "sfly-migrating": String(i) });
	for (const [i, r] of renames.entries()) await move(r.from, temp(i), r);
	for (const [i, r] of renames.entries()) await move(temp(i), r.to, r);
}
