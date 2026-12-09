// 前面节点的输出：派发时给输入解析用的作用域。
import {
	type InputsTooLargeReason,
	type ResolveBudget,
	type ResolveScope,
	referencedOutputKeys,
	resolveInputs,
} from "@sfly/orchestration";
import { MAX_SERVER_MESSAGE_BYTES } from "@sfly/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "../db/database.js";
import { tasks } from "../db/schema.js";

/** 取值见 earlier-outputs-sizes.test.ts。 */
export const VALUE_SIZE_BASE = 8;
export const VALUE_SIZE_DIVISOR = 8;
export const TEXT_SIZE_FACTOR = 8;

export interface EarlierOutputs {
	/** 节点 ID → 输出；没有输出的是空对象。 */
	earlierOutputs: Map<string, Record<string, unknown>>;
	/** 节点 ID → 成功的任务 ID。 */
	taskIds: Map<string, string>;
	/** 这个输入装不下。 */
	over: InputsTooLargeReason | undefined;
}

export interface EarlierScope extends ResolveScope {
	readonly over?: InputsTooLargeReason | undefined;
}

/** 解析输入。 */
export function resolveInputsIn(
	inputs: Record<string, unknown>,
	scope: EarlierScope,
	budget: ResolveBudget,
): Record<string, unknown> {
	if (scope.over !== undefined) throw budget.overflow(scope.over);
	return resolveInputs(inputs, scope, budget);
}

/** 数据库能存的键。 */
function storable(key: string): boolean {
	for (let i = 0; i < key.length; i++) {
		const code = key.charCodeAt(i);
		if (code === 0) return false;
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = key.charCodeAt(i + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
			i++;
		} else if (code >= 0xdc00 && code <= 0xdfff) return false;
	}
	return true;
}

export function earlierOutputsQuery(
	tx: Tx,
	chainInstanceId: string,
	refs: ReadonlyMap<string, ReadonlyMap<string, number>>,
	copied: ReadonlySet<string>,
	limit: number,
) {
	const wire = Object.fromEntries(
		[...refs].map(([node, keys]) => [node, Object.fromEntries(keys)]),
	);
	const textCap = limit * TEXT_SIZE_FACTOR;

	const refsRow = tx
		.$with("wire")
		.as(
			tx
				.select({ json: sql<unknown>`${JSON.stringify(wire)}::jsonb`.as("wire_json") })
				.from(sql`(select 1) as one`),
		);
	// 保留这一层，见 earlier-outputs-plan 测试。
	const outputs = sql`(select (case when jsonb_typeof(m.v) = 'object' then m.v else '{}'::jsonb end) as v from (select (${tasks.outputs} || '{}'::jsonb) as v offset 0) m offset 0) as o`;
	const picks = tx
		.select({
			sub: sql<unknown>`jsonb_object_agg(g.key, o.v -> g.key) filter (where o.v ? g.key)`.as("sub"),
		})
		.from(sql`${outputs}, jsonb_each_text(${refsRow.json} -> ${tasks.nodeId}) as g(key, cnt)`)
		.where(
			sql`${tasks.id}::text not in (select jsonb_array_elements_text(${JSON.stringify([...copied])}::jsonb))`,
		)
		.as("s");
	const perTask = tx.$with("per_task").as(
		tx
			.select({ id: tasks.id, nodeId: tasks.nodeId, sub: picks.sub })
			.from(tasks)
			.crossJoin(refsRow)
			.crossJoinLateral(picks)
			.where(
				and(
					eq(tasks.chainInstanceId, chainInstanceId),
					eq(tasks.status, "success"),
					sql`${refsRow.json} ? ${tasks.nodeId}`,
				),
			),
	);
	const picked = tx.$with("picked").as(
		tx
			.select({
				id: sql<string>`${perTask.id}::text`.as("id"),
				nodeId: perTask.nodeId,
				key: sql<string>`h.key`.as("pick_key"),
				cnt: sql<string>`h.cnt::bigint`.as("pick_cnt"),
				present: sql<boolean>`coalesce(${perTask.sub} ? h.key, false)`.as("present"),
				v: sql<unknown>`${perTask.sub} -> h.key`.as("v"),
			})
			.from(perTask)
			.crossJoin(refsRow)
			.crossJoinLateral(sql`jsonb_each_text(${refsRow.json} -> ${perTask.nodeId}) as h(key, cnt)`),
	);
	const sized = tx.$with("sized").as(
		tx
			.select({
				id: picked.id,
				nodeId: picked.nodeId,
				key: picked.key,
				cnt: picked.cnt,
				present: picked.present,
				vt: sql<string | null>`${picked.v}::text`.as("vt"),
				lb: sql<number>`case when not ${picked.present} then 0
					when jsonb_typeof(${picked.v}) = 'string' then octet_length(${picked.v} #>> '{}')
					when jsonb_typeof(${picked.v}) in ('array', 'object')
						then greatest(0, (pg_column_size(${picked.v}) - ${VALUE_SIZE_BASE}::int) / ${VALUE_SIZE_DIVISOR}::int)
					when jsonb_typeof(${picked.v}) = 'number' then 1
					else 4 end`.as("lb"),
			})
			.from(picked),
	);
	const totals = tx.$with("totals").as(
		tx
			.select({
				lbsum: sql<string>`coalesce(sum(${sized.cnt} * ${sized.lb}), 0)`.as("lbsum"),
				tsum: sql<string>`coalesce(sum(octet_length(${sized.vt})), 0)`.as("tsum"),
			})
			.from(sized),
	);
	const over = sql<boolean>`(${totals.lbsum} > ${limit}::bigint or ${totals.tsum} > ${textCap}::bigint)`;
	return tx
		.with(refsRow, perTask, picked, sized, totals)
		.select({
			over: over.as("over"),
			id: sized.id,
			nodeId: sized.nodeId,
			key: sized.key,
			present: sized.present,
			vt: sized.vt,
		})
		.from(totals)
		.leftJoin(sized, sql`not ${over}`);
}

/**
 * 前面节点的输出，供解析 `inputs` 用。`isEarlier`：这个节点 ID 在要解析的节点前面（链计划上的 {@link earlierThan}）。
 * `copied` 可以给一个函数：只有要读库时才调用。`missingAsNull`（always 节点）时，没有成功的节点按空输出处理，
 * 引用它的任何键得到 null（docs/SEMANTICS.md §2.4）。
 */
export async function loadEarlierOutputs(
	tx: Tx,
	chainInstanceId: string,
	isEarlier: (nodeId: string) => boolean,
	inputs: Record<string, unknown>,
	missingAsNull: boolean,
	options: { limit?: number; copied?: ReadonlySet<string> | (() => ReadonlySet<string>) } = {},
): Promise<EarlierOutputs> {
	const { limit = MAX_SERVER_MESSAGE_BYTES, copied = new Set<string>() } = options;
	const earlierOutputs = new Map<string, Record<string, unknown>>();
	const taskIds = new Map<string, string>();
	const referenced = referencedOutputKeys(inputs);
	if (referenced.over !== undefined) return { earlierOutputs, taskIds, over: referenced.over };

	const wanted = new Map<string, Map<string, number>>();
	const bare: string[] = [];
	for (const [node, keys] of referenced.nodes) {
		if (!isEarlier(node)) continue;
		const kept = new Map([...keys].filter(([key]) => storable(key)));
		if (kept.size > 0) wanted.set(node, kept);
		else bare.push(node);
	}

	if (wanted.size > 0) {
		const rows = await earlierOutputsQuery(
			tx,
			chainInstanceId,
			wanted,
			typeof copied === "function" ? copied() : copied,
			limit,
		);
		if (rows.some((row) => row.over)) return { earlierOutputs, taskIds, over: "resolved" };
		for (const row of rows) {
			if (row.id === null) continue;
			const node = row.nodeId as string;
			let target = earlierOutputs.get(node);
			if (target === undefined) {
				target = {};
				earlierOutputs.set(node, target);
				taskIds.set(node, row.id);
			}
			if (row.present === true) {
				Object.defineProperty(target, row.key as string, {
					value: JSON.parse(row.vt as string),
					enumerable: true,
					writable: true,
					configurable: true,
				});
			}
		}
	}
	if (bare.length > 0) {
		const done = await tx
			.select({ id: tasks.id, nodeId: tasks.nodeId })
			.from(tasks)
			.where(
				and(
					eq(tasks.chainInstanceId, chainInstanceId),
					eq(tasks.status, "success"),
					inArray(tasks.nodeId, bare),
				),
			);
		for (const row of done) {
			earlierOutputs.set(row.nodeId, {});
			taskIds.set(row.nodeId, row.id);
		}
	}
	if (missingAsNull) {
		for (const node of [...wanted.keys(), ...bare]) {
			if (!earlierOutputs.has(node)) earlierOutputs.set(node, {});
		}
	}
	return { earlierOutputs, taskIds, over: undefined };
}
