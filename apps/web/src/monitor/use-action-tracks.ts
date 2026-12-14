import {
	type ActionPage,
	type ActionSummaryView,
	type AttemptView,
	actionsApi,
	type ChainRunView,
	MAX_ACTION_PAGE,
	type RunView,
} from "@sfly/schema";
import { type QueryKey, useQueries, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { failedTotal } from "#/actions/action-filter";
import { summaryQuery } from "#/actions/use-task-actions";
import { apiQuery, callApi } from "#/lib/api";
import { STATUS_POLL_MS } from "#/lib/polling";
import { useRefetchWhenPollingStops } from "#/lib/use-refetch-when-polling-stops";
import {
	controlPlanePeriodsOf,
	type PreparedTracks,
	prepareTracks,
	RARE_MAX,
	rareNames,
	type TrackSource,
	windowReadOf,
} from "./action-tracks";
import { nodeKey } from "./node-ref";
import type { TimeRange } from "./timeline-model";

/** 少见的名称最多单独读几种（个数少的先读）；更多的只在最新一页里有。 */
const RARE_PAGES = 10;
/**
 * 放大到一段时间时，每次尝试按窗口最多读几页（{@link MAX_ACTION_PAGE} 条一页）。更早的没读到，只知道个数，
 * 时间线上画成平均分布的带，写明实际分布不知道（#379）。
 */
const WINDOW_PAGES = 4;

interface Started {
	/** 节点的键（node-ref.ts 的 nodeKey）。 */
	node: string;
	attempt: AttemptView & { started_at: string };
}

type PageQuery = {
	limit: number;
	failed?: "true";
	name?: string;
	before?: string;
	/** 放大到一段时间时：只要与 [from, until) 有交集的明细（ISO 时间）。 */
	from?: string;
	until?: string;
};

/** 一次尝试除了最新一页还要读的页：失败的、每种少见的名称。 */
function extraPagesOf(summary: ActionSummaryView): { query: PageQuery; version: string }[] {
	const pages: { query: PageQuery; version: string }[] = [];
	const failed = failedTotal(summary);
	if (failed > 0) {
		pages.push({ query: { limit: MAX_ACTION_PAGE, failed: "true" }, version: String(failed) });
	}
	const rare = rareNames(summary.names);
	const names = summary.names
		.filter((n) => rare.has(n.name))
		.sort((a, b) => a.total - b.total)
		.slice(0, RARE_PAGES);
	for (const n of names) {
		const running = summary.running.filter((a) => a.name === n.name).map((a) => a.id);
		pages.push({
			query: { limit: RARE_MAX, name: n.name },
			version: `${n.total}|${n.failed}|${running.join(",")}`,
		});
	}
	return pages;
}

const pageQuery = (taskId: string, query: PageQuery) =>
	apiQuery(actionsApi.page, { params: { id: taskId }, query });

/**
 * 从 `before`（不传就是从新到旧的第一页）起顺序读窗口里的明细，最多 `max` 页。一页没读到、或者运行已过保留期（`expired`）就停。
 */
async function readWindowPages(
	taskId: string,
	view: TimeRange,
	before: string | undefined,
	max: number,
): Promise<ActionPage[]> {
	const from = new Date(view.start).toISOString();
	const until = new Date(view.end).toISOString();
	const pages: ActionPage[] = [];
	let cursor = before;
	for (let i = 0; i < max; i++) {
		const page = await callApi(actionsApi.page, {
			params: { id: taskId },
			query: {
				limit: MAX_ACTION_PAGE,
				from,
				until,
				...(cursor === undefined ? {} : { before: cursor }),
			},
		});
		if (page.expired) return pages;
		pages.push(page);
		cursor = page.before ?? undefined;
		if (cursor === undefined) break;
	}
	return pages;
}

/**
 * 时间线上的动作轨道要用的数据（use-task-actions.ts 之外的另一个读者）：展开的链上每个开始执行过的包节点的每次尝试读一份摘要
 * （和底部面板共用缓存，执行中每 {@link STATUS_POLL_MS} 重读，结束时再读一次），有动作的再读最新一页明细
 * （{@link MAX_ACTION_PAGE} 条，明细不多时就是全部）；最新一页不是全部时，再读失败的一页和每种少见名称的一页。
 * 放大到一段时间（`view`）时，与它相交的尝试再按这个窗口读明细：画出来的是动作的真实位置，没读到的时段不再画满（#379）。
 * 不连推送：每个有动作的节点一条 SSE 会占满浏览器对同源的连接数（polling.ts）。摘要里相关的计数变了才重读对应的页，
 * 所以执行中、动作很多的节点约每 5 秒重读一次最新一页。返回每个有动作的节点（nodeKey）合好的轨道数据。
 */
export function useActionTracks(
	run: RunView,
	/** 展开了节点的链：只给看得见的节点读（汇总模式下一个都不读）。 */
	open: (chain: Pick<ChainRunView, "id">) => boolean,
	/** 看的范围：放大了（不是整个运行）时按它读窗口里的明细；看全程时为 null。 */
	view: TimeRange | null,
): ReadonlyMap<string, PreparedTracks> {
	const queryClient = useQueryClient();
	const openIds = run.chains
		.filter(open)
		.map((c) => c.id)
		.join(" ");
	// biome-ignore lint/correctness/useExhaustiveDependencies: openIds 代表 open 的结果
	const started = useMemo(
		() =>
			run.chains.filter(open).flatMap((chain) =>
				chain.nodes
					.filter((n) => n.kind === "package")
					.flatMap((n) =>
						n.attempts
							.filter((a): a is Started["attempt"] => a.started_at !== null)
							.map(
								(attempt): Started => ({
									node: nodeKey({ chainInstanceId: chain.id, nodeId: n.node_id }),
									attempt,
								}),
							),
					),
			),
		[run, openIds],
	);

	const summaries = useQueries({
		queries: started.map(({ attempt }) => ({
			...summaryQuery(attempt.task_id),
			refetchInterval: attempt.status === "running" ? STATUS_POLL_MS : false,
		})),
	});
	const withActions = started.flatMap((s, i) => {
		const summary = summaries[i]?.data;
		return summary && summary.total > 0 ? [{ ...s, summary }] : [];
	});

	const latest = useQueries({
		queries: withActions.map(({ attempt }) => ({
			...pageQuery(attempt.task_id, { limit: MAX_ACTION_PAGE }),
			staleTime: Number.POSITIVE_INFINITY,
		})),
	});
	const extraRequests = withActions.flatMap((s, i) =>
		latest[i]?.data?.before == null
			? []
			: extraPagesOf(s.summary).map((p) => ({ owner: s.attempt.task_id, ...p })),
	);
	const extraResults = useQueries({
		queries: extraRequests.map(({ owner, query }) => ({
			...pageQuery(owner, query),
			staleTime: Number.POSITIVE_INFINITY,
		})),
	});

	// 放大到一段时间时，与窗口相交的尝试按窗口读明细（#379）。第一页随摘要重读，更早的几页读到一次就留着：
	// 执行中的尝试稳态下每个窗口只有第一页在重读，不会每 5 秒把整个窗口（最多 WINDOW_PAGES 页）重读一遍。
	const windowed =
		view === null
			? []
			: withActions.filter(
					({ attempt }) =>
						Date.parse(attempt.started_at) < view.end &&
						(attempt.ended_at === null || Date.parse(attempt.ended_at) >= view.start),
				);
	const windowHeadKey = (taskId: string) =>
		["action-window", taskId, view?.start ?? 0, view?.end ?? 0] as const;
	/**
	 * 第一页之前的几页。键里不带第一页给出的游标：带着的话第一页每推进一条游标就变，这几页会被整套重读；
	 * 不带着就只在第一次（或缓存过期后）从当时的第一页游标读一次。重叠的那几条按动作 id 去重（{@link prepareTracks}）。
	 */
	const windowMoreKey = (taskId: string) =>
		["action-window-more", taskId, view?.start ?? 0, view?.end ?? 0] as const;
	const windowHeads = useQueries({
		queries: windowed.map(({ attempt }) => ({
			queryKey: windowHeadKey(attempt.task_id),
			queryFn: () => (view === null ? [] : readWindowPages(attempt.task_id, view, undefined, 1)),
			staleTime: Number.POSITIVE_INFINITY,
		})),
	});
	const windowMoreCursors =
		view === null
			? []
			: windowed.flatMap(({ attempt }, i) => {
					const before = windowHeads[i]?.data?.[0]?.before ?? undefined;
					return before === undefined ? [] : [{ taskId: attempt.task_id, before }];
				});
	const windowMores = useQueries({
		queries: windowMoreCursors.map(({ taskId, before }) => ({
			queryKey: windowMoreKey(taskId),
			queryFn: () => (view === null ? [] : readWindowPages(taskId, view, before, WINDOW_PAGES - 1)),
			staleTime: Number.POSITIVE_INFINITY,
		})),
	});
	const windowPages = new Map<string, readonly ActionPage[]>();
	windowed.forEach(({ attempt }, i) => {
		const head = windowHeads[i]?.data;
		if (head === undefined) return;
		const more = windowMoreCursors.flatMap((r, j) =>
			r.taskId === attempt.task_id ? (windowMores[j]?.data ?? []) : [],
		);
		windowPages.set(attempt.task_id, [...head, ...more]);
	});

	// 尝试结束时再读一次摘要（之后不再定时重读）：结束时的那一份正在做的为空。
	useRefetchWhenPollingStops(
		started
			.filter((s) => s.attempt.status === "running")
			.map((s) => summaryQuery(s.attempt.task_id).queryKey),
	);

	// 摘要里和一页相关的计数变了（或者尝试结束了）才重读那一页。
	const pageVersions = new Map<string, { key: QueryKey; version: string }>();
	withActions.forEach(({ attempt, summary }) => {
		const { queryKey } = pageQuery(attempt.task_id, { limit: MAX_ACTION_PAGE });
		const version = `${attempt.status}|${summary.total}|${summary.recent[0]?.id ?? ""}|${summary.running.length}`;
		pageVersions.set(JSON.stringify(queryKey), { key: queryKey, version });
	});
	for (const { owner, query, version } of extraRequests) {
		const status = started.find((s) => s.attempt.task_id === owner)?.attempt.status;
		const { queryKey } = pageQuery(owner, query);
		pageVersions.set(JSON.stringify(queryKey), { key: queryKey, version: `${status}|${version}` });
	}
	for (const { attempt, summary } of windowed) {
		// 只有第一页跟着摘要重读；更早的几页的键里带着游标，游标没变就不动。
		const queryKey = windowHeadKey(attempt.task_id);
		const version = `${attempt.status}|${summary.total}|${summary.recent[0]?.id ?? ""}|${summary.running.length}`;
		pageVersions.set(JSON.stringify(queryKey), { key: queryKey, version });
	}
	const versionKey = [...pageVersions.entries()].map(([k, v]) => `${k}=${v.version}`).join("\n");
	const seenVersions = useRef(new Map<string, string>());
	// biome-ignore lint/correctness/useExhaustiveDependencies: versionKey 包含了 pageVersions 的全部内容
	useEffect(() => {
		for (const [hash, { key, version }] of pageVersions) {
			const before = seenVersions.current.get(hash);
			seenVersions.current.set(hash, version);
			if (before !== undefined && before !== version) {
				void queryClient.refetchQueries({ queryKey: key, exact: true });
			}
		}
	}, [versionKey, queryClient]);

	const cache = useRef(new Map<string, { deps: unknown[]; prepared: PreparedTracks }>());
	const byNode = new Map<string, { sources: TrackSource[]; deps: unknown[] }>();
	withActions.forEach(({ node, attempt, summary }, i) => {
		const page: ActionPage | undefined = latest[i]?.data;
		const pages = [
			page,
			...extraRequests.flatMap((e, j) =>
				e.owner === attempt.task_id ? [extraResults[j]?.data] : [],
			),
		].filter((p): p is ActionPage => p !== undefined && !p.expired);
		const win = (windowPages.get(attempt.task_id) ?? []).filter((p) => !p.expired);
		const source: TrackSource = {
			taskId: attempt.task_id,
			summary,
			details: [...pages, ...win].flatMap((p) => p.actions),
			loadedFrom:
				page?.before == null
					? null
					: Date.parse(page.actions.at(-1)?.started_at ?? attempt.started_at),
			windowRead: view === null ? null : windowReadOf(win, view),
			controlPlanePeriods: controlPlanePeriodsOf(pages, win),
			startedAt: Date.parse(attempt.started_at),
			endedAt: attempt.ended_at === null ? null : Date.parse(attempt.ended_at),
		};
		const entry = byNode.get(node) ?? { sources: [], deps: [] };
		byNode.set(node, entry);
		entry.sources.push(source);
		entry.deps.push(summary, attempt.ended_at, ...pages, ...win);
	});
	const out = new Map<string, PreparedTracks>();
	for (const [node, { sources, deps }] of byNode) {
		const cached = cache.current.get(node);
		const same =
			cached !== undefined &&
			cached.deps.length === deps.length &&
			cached.deps.every((d, i) => d === deps[i]);
		const prepared = same ? cached.prepared : prepareTracks(sources);
		if (!same) cache.current.set(node, { deps, prepared });
		out.set(node, prepared);
	}
	return out;
}
