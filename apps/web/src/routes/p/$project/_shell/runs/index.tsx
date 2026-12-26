import { orchestrationsApi, type RunListItem, runListApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useRef } from "react";
import { z } from "zod";
import { EmptyState, QueryView, TableSkeleton } from "#/components/feedback/states";
import { useListNavigation } from "#/components/list-navigation";
import { Page, PageHeader, Panel } from "#/components/page";
import { UntrustedParts } from "#/components/untrusted-text";
import { apiQuery } from "#/lib/api";
import { cn } from "#/lib/cn";
import { MESSAGE, PAGE, RUN_STATUS_LABEL } from "#/lib/copy";
import { memberPlain } from "#/lib/member-fields";
import { LIVE_POLL_MS } from "#/lib/polling";
import { keepWithinProject, useProject, useProjects } from "#/lib/project";
import { useNow } from "#/lib/use-now";
import { useSearchInput } from "#/lib/use-search-input";
import { RunDetailPanel } from "#/run-records/RunDetailPanel";
import { RunRecordsTable } from "#/run-records/RunRecordsTable";
import {
	filterByRange,
	nextSelected,
	pageSlice,
	panelCloseFocusTarget,
	RECORDS_DENSITY_OPTIONS,
	RECORDS_PAGE_SIZE,
	RECORDS_RANGE_OPTIONS,
	type RecordsDensity,
	recordsEmptyCopy,
	recordsPage,
	recordsSubtitleParts,
} from "#/run-records/records-model";
import { buttonVariants } from "@/components/ui/button";
import { PlayIcon, SearchIcon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Pagination } from "@/components/ui/pagination";
import { Segmented } from "@/components/ui/segmented";

const STATUSES = ["running", "failed", "success", "cancelled"] as const;

/** 筛选条件放在查询参数里，可以直接分享链接；不合法的值当作没给。 */
const RunsSearch = z.object({
	status: z.enum(STATUSES).optional().catch(undefined),
	scenario: z.string().optional().catch(undefined),
	q: z.string().optional().catch(undefined),
	range: z.enum(["7d"]).optional().catch(undefined),
	density: z.enum(["compact"]).optional().catch(undefined),
	page: z.coerce.number().int().min(1).optional().catch(undefined),
	selected: z.string().optional().catch(undefined),
});

export const Route = createFileRoute("/p/$project/_shell/runs/")({
	staticData: { crumb: PAGE.runs },
	validateSearch: RunsSearch,
	component: RunsPage,
});

/** 运行记录（04-C / 04-D）：单表 + 分页 + 选中后的右侧详情面板；运行号与「详情/查看」进 02 运行监控。 */
function RunsPage() {
	const project = useProject();
	const search = Route.useSearch();
	const runs = useQuery({
		...apiQuery(runListApi.list, {
			params: { project },
			query: {
				status: search.status,
				orchestration_id: search.scenario,
				q: search.q,
				limit: 500,
			},
		}),
		// 实时更新：进度、新运行、运行结束；轮询不重置筛选、选中与焦点。
		refetchInterval: LIVE_POLL_MS,
		placeholderData: keepWithinProject(project),
	});
	useListNavigation();
	const projects = useProjects();
	const projectName =
		projects.data?.projects.find((item) => item.id === project)?.display_name ?? project;
	const now = useNow(runs.data?.runs.some((r) => r.status === "running") ?? false);
	const filteredRuns = filterByRange(runs.data?.runs ?? [], search.range, now);
	const pager = recordsPage(filteredRuns.length, search.page ?? 1, RECORDS_PAGE_SIZE);
	const visible = pageSlice(filteredRuns, pager.page, RECORDS_PAGE_SIZE).items;
	const selectedRun = search.selected
		? (filteredRuns.find((run) => run.id === search.selected) ?? null)
		: null;
	const isFiltered =
		search.status !== undefined || !!search.scenario || !!search.q || search.range !== undefined;

	return (
		<Page>
			<PageHeader
				title={PAGE.runs}
				description={
					<UntrustedParts
						parts={recordsSubtitleParts(projectName, filteredRuns.length, selectedRun)}
					/>
				}
			/>
			<Toolbar />
			<QueryView
				query={runs}
				loading={
					<Panel>
						<TableSkeleton columns={9} />
					</Panel>
				}
				errorTitle="无法加载运行记录"
			>
				{() =>
					filteredRuns.length === 0 ? (
						<Panel>
							<RecordsEmpty filtered={isFiltered} project={project} />
						</Panel>
					) : (
						<RunsBody
							runs={visible}
							now={now}
							pager={pager}
							selectedRun={selectedRun}
							query={search}
						/>
					)
				}
			</QueryView>
		</Page>
	);
}

function RecordsEmpty({ filtered, project }: { filtered: boolean; project: string }) {
	const copy = recordsEmptyCopy(filtered);
	return (
		<EmptyState
			icon={filtered ? <SearchIcon /> : <PlayIcon />}
			title={copy.title}
			description={copy.description}
		>
			{!filtered && (
				<Link to="/p/$project/orchestrations" params={{ project }} className={buttonVariants()}>
					去场景编排
				</Link>
			)}
		</EmptyState>
	);
}

function RunsBody({
	runs,
	now,
	pager,
	selectedRun,
	query,
}: {
	runs: readonly RunListItem[];
	now: number;
	pager: ReturnType<typeof recordsPage>;
	selectedRun: RunListItem | null;
	query: z.infer<typeof RunsSearch>;
}) {
	// 这个属性不叫 `search`：对象模式和 `.search` 访问都会撞 String.prototype.search，被 reference-tree 的 RB / RM3 规则拦。
	const search = query;
	const navigate = useNavigate({ from: Route.fullPath });
	const tableRef = useRef<HTMLDivElement>(null);
	const openerRef = useRef<string | null>(null);
	const pendingFocusRef = useRef<string | null>(null);
	const closeFocusRef = useRef<ReturnType<typeof panelCloseFocusTarget> | null>(null);
	const closePanelRef = useRef<() => void>(() => {});
	const ids = runs.map((run) => run.id);

	const update = (patch: Partial<z.infer<typeof RunsSearch>>) =>
		void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true });

	const focusRow = useCallback((id: string) => {
		const el = tableRef.current?.querySelector<HTMLElement>(
			`[data-run-id="${id}"] [data-list-primary]`,
		);
		if (el) {
			el.focus();
			return true;
		}
		return false;
	}, []);

	useEffect(() => {
		const id = pendingFocusRef.current;
		if (!id || search.selected !== id) return;
		pendingFocusRef.current = null;
		focusRow(id);
	}, [search.selected, focusRow]);

	useEffect(() => {
		if (search.selected !== undefined) return;
		const target = closeFocusRef.current;
		if (!target) return;
		closeFocusRef.current = null;
		if (target.kind === "row" && focusRow(target.id)) return;
		document.querySelector<HTMLElement>("h1")?.focus();
	}, [search.selected, focusRow]);

	const openPanel = (id: string) => {
		openerRef.current = id;
		update({ selected: id });
	};

	const closePanel = () => {
		const target = panelCloseFocusTarget(openerRef.current ?? undefined, ids);
		closeFocusRef.current = target;
		update({ selected: undefined });
	};
	closePanelRef.current = closePanel;

	// 焦点不在行或面板里（比如鼠标点开面板后焦点落在页面上）时，Esc 也能关面板。
	const panelOpen = selectedRun !== null;
	useEffect(() => {
		if (!panelOpen) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			event.preventDefault();
			closePanelRef.current();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [panelOpen]);

	const moveSelection = (from: string, step: 1 | -1) => {
		const target = nextSelected(ids, from, step);
		if (!target) return;
		openerRef.current = target;
		if (target === from) return;
		pendingFocusRef.current = target;
		update({ selected: target });
	};

	const goPage = (page: number) => {
		update({ page });
		tableRef.current?.scrollIntoView({ block: "start" });
	};

	const narrow = selectedRun !== null;
	const compact = search.density === "compact";

	return (
		<div
			ref={tableRef}
			className={cn("flex flex-col gap-4", narrow && "xl:flex-row xl:items-start")}
		>
			<div className="min-w-0 flex-1">
				{/* 面板打开时给表格区留出舒适密度的最小高度：切到紧凑密度页面总高不变，右侧面板不跳。 */}
				<Panel style={narrow ? { minHeight: 38 + runs.length * 48 } : undefined}>
					<RunRecordsTable
						runs={runs}
						now={now}
						selectedId={selectedRun?.id ?? null}
						narrow={narrow}
						compact={compact}
						onSelect={openPanel}
						onClose={closePanel}
						onMove={moveSelection}
					/>
				</Panel>
				<Pagination
					className="mt-4"
					page={pager.page}
					pageSize={RECORDS_PAGE_SIZE}
					total={pager.total}
					summary="runs"
					onChange={goPage}
				/>
			</div>
			{selectedRun && <RunDetailPanel run={selectedRun} now={now} onClose={closePanel} />}
		</div>
	);
}

function Toolbar() {
	const project = useProject();
	const search = Route.useSearch();
	const navigate = useNavigate({ from: Route.fullPath });
	const update = (patch: Partial<z.infer<typeof RunsSearch>>) =>
		void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true });
	const changeFilter = (patch: Partial<z.infer<typeof RunsSearch>>) =>
		update({ ...patch, page: undefined, selected: undefined });

	// 与命令面板共用同一个缓存（默认列表：没有归档的场景）；已归档的场景单独列出，历史运行仍可回看。
	const scenarios = useQuery(apiQuery(orchestrationsApi.list, { params: { project }, query: {} }));
	const archived = useQuery(
		apiQuery(orchestrationsApi.list, { params: { project }, query: { archived: "true" } }),
	);

	const searchBox = useSearchInput(search.q, (q) => changeFilter({ q }));

	return (
		<div className="mb-4 flex flex-wrap items-center gap-2">
			<span className="relative inline-flex w-64">
				<SearchIcon
					aria-hidden
					className="pointer-events-none absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground"
				/>
				<Input
					type="search"
					aria-label="搜索运行编号或触发人"
					placeholder="搜索运行号或触发人"
					className="pl-8"
					ref={searchBox.ref}
					value={searchBox.value}
					onChange={(event) => searchBox.onChange(event.target.value)}
					onKeyDown={searchBox.onKeyDown}
				/>
			</span>
			<NativeSelect
				aria-label="场景"
				className="w-38"
				value={search.scenario ?? ""}
				onChange={(event) => changeFilter({ scenario: event.target.value || undefined })}
			>
				<option value="">全部场景</option>
				{scenarios.data?.orchestrations.map((o) => (
					<option key={o.id} value={o.id}>
						{memberPlain("scenario.name", o.name)}
					</option>
				))}
				{!!archived.data?.orchestrations.length && (
					<optgroup label={MESSAGE.archived}>
						{archived.data.orchestrations.map((o) => (
							<option key={o.id} value={o.id}>
								{memberPlain("scenario.name", o.name)}（{MESSAGE.archived}）
							</option>
						))}
					</optgroup>
				)}
			</NativeSelect>
			<NativeSelect
				aria-label="状态"
				className="w-35"
				value={search.status ?? ""}
				onChange={(event) =>
					changeFilter({
						status: (event.target.value || undefined) as (typeof STATUSES)[number] | undefined,
					})
				}
			>
				<option value="">全部状态</option>
				{STATUSES.map((status) => (
					<option key={status} value={status}>
						{RUN_STATUS_LABEL[status]}
					</option>
				))}
			</NativeSelect>
			<NativeSelect
				aria-label="时间"
				className="w-34"
				value={search.range ?? "all"}
				onChange={(event) =>
					changeFilter({
						range: event.target.value === "7d" ? "7d" : undefined,
					})
				}
			>
				{RECORDS_RANGE_OPTIONS.map((option) => (
					<option key={option.value} value={option.value}>
						{option.label}
					</option>
				))}
			</NativeSelect>
			<span className="flex-1" />
			<Segmented<RecordsDensity>
				label="行高"
				value={search.density ?? "comfortable"}
				onChange={(value) => update({ density: value === "compact" ? "compact" : undefined })}
				options={RECORDS_DENSITY_OPTIONS}
			/>
		</div>
	);
}
