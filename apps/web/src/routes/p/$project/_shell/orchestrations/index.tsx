import { agentsApi, orchestrationsApi, packagesApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";
import { z } from "zod";
import { useOverlays } from "#/components/app-shell/overlays";
import { EmptyState, QueryView, TableSkeleton } from "#/components/feedback/states";
import { useListNavigation } from "#/components/list-navigation";
import { Page, PageHeader, Panel } from "#/components/page";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { apiQuery } from "#/lib/api";
import { MESSAGE, PAGE, TERM } from "#/lib/copy";
import { formatDateTime } from "#/lib/format";
import { STATUS_POLL_MS } from "#/lib/polling";
import { keepWithinProject, useProject, useProjects } from "#/lib/project";
import { untrustedPlain } from "#/lib/untrusted-text";
import { useSearchInput } from "#/lib/use-search-input";
import {
	emptySubtitleParts,
	favoritesStorageKey,
	filterScenarios,
	parseFavorites,
	SCENARIO_SORT_OPTIONS,
	type ScenarioSort,
	scenarioFilterChips,
	scenarioPrepItems,
	scenarioSubtitleParts,
	scenarioTemplateLinkLabel,
	sortScenarios,
	toggleFavorite,
} from "#/scenarios/list-model";
import { ScenarioEmptyCard } from "#/scenarios/ScenarioEmpty";
import { ScenarioFilterChips } from "#/scenarios/ScenarioFilters";
import { ScenarioCards, ScenarioRunDrawer, ScenarioTable } from "#/scenarios/ScenarioList";
import { Button } from "@/components/ui/button";
import {
	ArchiveIcon,
	LayersIcon,
	LayoutGridIcon,
	ListIcon,
	PlusIcon,
	SearchIcon,
} from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Segmented } from "@/components/ui/segmented";

/** 搜索、筛选与视图放在查询参数里：刷新和分享链接都保持。 */
const ScenariosSearch = z.object({
	q: z.string().optional().catch(undefined),
	status: z.enum(["running", "failed", "success"]).optional().catch(undefined),
	agent: z.string().optional().catch(undefined),
	archived: z.boolean().optional().catch(undefined),
	view: z.enum(["card", "table"]).optional().catch(undefined),
	/** 04-A 的筛选 chip：草稿 / 已发布 / 收藏（缺省 = 全部）。 */
	filter: z.enum(["draft", "published", "favorite"]).optional().catch(undefined),
	/** 04-A 的排序：最近更新 / 最近运行 / 名称（缺省 = 最近更新）。 */
	sort: z.enum(["updated", "last_run", "name"]).optional().catch(undefined),
});
type ScenariosSearch = z.infer<typeof ScenariosSearch>;

export const Route = createFileRoute("/p/$project/_shell/orchestrations/")({
	staticData: { crumb: PAGE.scenarios },
	validateSearch: ScenariosSearch,
	component: ScenariosPage,
});

const STATUS_OPTIONS = [
	{ value: "all", label: "全部" },
	{ value: "running", label: "运行中" },
	{ value: "failed", label: "最近失败" },
	{ value: "success", label: "最近成功" },
] as const;

/** 收藏的本地存储：没有后端接口，收藏只记在这个浏览器里（按项目分开）。 */
function readFavorites(project: string): string[] {
	try {
		return typeof localStorage === "undefined"
			? []
			: parseFavorites(localStorage.getItem(favoritesStorageKey(project)));
	} catch {
		return [];
	}
}

function useFavorites(project: string) {
	const [state, setState] = useState<{ project: string; ids: string[] }>(() => ({
		project,
		ids: readFavorites(project),
	}));
	const ids = state.project === project ? state.ids : readFavorites(project);
	const toggle = useCallback(
		(id: string) => {
			setState((prev) => {
				const base = prev.project === project ? prev.ids : readFavorites(project);
				const next = toggleFavorite(base, id);
				try {
					if (typeof localStorage !== "undefined") {
						localStorage.setItem(favoritesStorageKey(project), JSON.stringify(next));
					}
				} catch {
					// 存不进去（隐私模式、配额满）时只在这次打开里生效
				}
				return { project, ids: next };
			});
		},
		[project],
	);
	return { ids, toggle };
}

function ScenariosPage() {
	const project = useProject();
	const search = Route.useSearch();
	const navigate = useNavigate({ from: Route.fullPath });
	const overlays = useOverlays();
	const setSearch = (patch: Partial<ScenariosSearch>) =>
		navigate({ search: (s) => ({ ...s, ...patch }), replace: true });

	const scenarios = useQuery({
		...apiQuery(orchestrationsApi.list, {
			params: { project },
			query: {
				q: search.q || undefined,
				status: search.status,
				agent: search.agent,
				archived: search.archived ? "true" : undefined,
			},
		}),
		// 搜索、切换筛选时保留上一次的结果，不闪骨架（换了项目不保留）；运行状态每 5 秒刷新。
		placeholderData: keepWithinProject(project),
		refetchInterval: STATUS_POLL_MS,
	});
	const agents = useQuery(apiQuery(agentsApi.list, { params: { project } }));
	const favorites = useFavorites(project);
	const projects = useProjects();
	const filter = search.filter ?? "all";
	const sort: ScenarioSort = search.sort ?? "updated";
	const all = scenarios.data?.orchestrations ?? [];
	const favSet = useMemo(() => new Set(favorites.ids), [favorites.ids]);
	const filtered = Boolean(search.q || search.status || search.agent || search.filter);
	const chips = scenarioFilterChips(all, filter, favSet);
	const visible = sortScenarios(filterScenarios(all, filter, favSet), sort);
	// 04-B：没有任何场景（没有筛选、不在归档视图）时不显示搜索框、筛选和卡片，只留页头主按钮与空态卡。
	const showEmpty =
		!filtered && !search.archived && scenarios.data !== undefined && all.length === 0;
	const packages = useQuery({
		...apiQuery(packagesApi.list, { params: { project } }),
		enabled: showEmpty,
	});
	const projectName =
		projects.data?.projects.find((p) => p.id === project)?.display_name ?? project;
	const subtitleParts = showEmpty
		? emptySubtitleParts(projectName)
		: scenarioSubtitleParts(projectName, all, favSet);
	const searchBox = useSearchInput(search.q, (q) => setSearch({ q }));
	useListNavigation();
	const view = search.view ?? "card";
	const latestUpdated = visible.reduce<string | null>(
		(latest, s) => (latest === null || s.updated_at > latest ? s.updated_at : latest),
		null,
	);
	const clearFilters = () =>
		setSearch({ q: undefined, status: undefined, agent: undefined, filter: undefined });

	return (
		<Page>
			<PageHeader
				title={search.archived ? PAGE.archivedScenarios : PAGE.scenarios}
				count={scenarios.data?.orchestrations.length}
				description={scenarios.data ? <UntrustedParts parts={subtitleParts} /> : undefined}
				actions={
					<Button variant="primary" onClick={() => overlays.project?.newScenario()}>
						<PlusIcon />
						新建场景
					</Button>
				}
			/>
			{!showEmpty && (
				<>
					<div className="mb-2 flex flex-wrap items-center gap-2">
						<div className="relative w-65">
							<SearchIcon
								aria-hidden
								className="pointer-events-none absolute top-1/2 left-2.25 size-4 -translate-y-1/2 text-muted-foreground"
							/>
							<Input
								type="search"
								aria-label="搜索场景"
								placeholder="按名称、说明或 Agent 搜索"
								className="pl-7.5"
								ref={searchBox.ref}
								value={searchBox.value}
								onChange={(e) => searchBox.onChange(e.target.value)}
								onKeyDown={searchBox.onKeyDown}
							/>
						</div>
						<ScenarioFilterChips
							chips={chips}
							onSelect={(id) => setSearch({ filter: id === "all" ? undefined : id })}
						/>
						<NativeSelect
							aria-label="排序"
							className="w-37.5"
							value={sort}
							onChange={(e) =>
								setSearch({
									sort: e.target.value === "updated" ? undefined : (e.target.value as ScenarioSort),
								})
							}
						>
							{SCENARIO_SORT_OPTIONS.map((o) => (
								<option key={o.value} value={o.value}>
									{o.label}
								</option>
							))}
						</NativeSelect>
						<span className="flex-1" />
						<Segmented
							label="视图"
							value={view}
							onChange={(v) => setSearch({ view: v === "card" ? undefined : v })}
							options={[
								{ value: "card", label: "卡片视图", icon: <LayoutGridIcon /> },
								{ value: "table", label: "表格视图", icon: <ListIcon /> },
							]}
						/>
					</div>
					<div className="mb-3.5 flex flex-wrap items-center gap-2">
						<Segmented
							label="最近运行"
							value={search.status ?? "all"}
							onChange={(v) => setSearch({ status: v === "all" ? undefined : v })}
							options={STATUS_OPTIONS}
						/>
						<NativeSelect
							aria-label="Agent"
							className="w-40"
							value={search.agent ?? ""}
							onChange={(e) => setSearch({ agent: e.target.value || undefined })}
						>
							<option value="">全部 Agent</option>
							{agents.data?.agents.map((a) => (
								<option key={a.name} value={a.name}>
									{untrustedPlain(a.name)}
								</option>
							))}
						</NativeSelect>
						<span className="flex-1" />
						<Button
							variant="ghost"
							size="sm"
							aria-pressed={Boolean(search.archived)}
							className="aria-pressed:bg-muted aria-pressed:text-foreground"
							onClick={() => setSearch({ archived: search.archived ? undefined : true })}
						>
							<ArchiveIcon />
							已归档
							<span className="font-mono text-muted-foreground">
								{scenarios.data?.archived_count ?? ""}
							</span>
						</Button>
					</div>
				</>
			)}
			{!showEmpty && view === "card" && visible.length > 0 && (
				<div className="mb-2.5 flex items-center gap-2">
					<LayersIcon aria-hidden="true" className="size-4 flex-none text-(--primary)" />
					<h2 className="m-0 text-body-strong text-foreground">
						<UntrustedText text={projectName} />
					</h2>
					<span className="font-mono text-mono-sm text-muted-foreground">
						{visible.length} 个场景
					</span>
					{latestUpdated && (
						<span className="ml-auto font-mono text-mono-sm text-muted-foreground">
							最近更新 {formatDateTime(latestUpdated)}
						</span>
					)}
				</div>
			)}
			<ScenarioRunDrawer>
				<QueryView
					query={scenarios}
					loading={
						<Panel>
							<TableSkeleton columns={6} />
						</Panel>
					}
					errorTitle={MESSAGE.loadFailed(TERM.scenario)}
					isEmpty={(d) => d.orchestrations.length === 0}
					empty={
						filtered ? (
							<Panel>
								<EmptyState
									icon={<SearchIcon />}
									title="没有匹配的场景"
									description="换个关键词，或清除筛选条件。"
								>
									<Button onClick={clearFilters}>清除筛选</Button>
								</EmptyState>
							</Panel>
						) : search.archived ? (
							<Panel>
								<EmptyState
									icon={<ArchiveIcon />}
									title="没有已归档的场景"
									description="归档的场景不出现在列表里、不能运行，可以在这里恢复。"
								/>
							</Panel>
						) : (
							<ScenarioEmptyCard
								prep={scenarioPrepItems({
									agents: (agents.data?.agents ?? []).map((a) => ({
										name: a.name,
										status: a.status,
										running_tasks: a.running_tasks,
										info: { slots: a.info.slots },
									})),
									packages: (packages.data?.packages ?? []).map((p) => ({
										name: p.name,
										latest_version: p.latest_version,
										versions: p.versions,
									})),
								})}
								templateLabel={scenarioTemplateLinkLabel(null)}
								links={{
									fix: (target, label) => (
										<Link
											to={target === "agents" ? "/p/$project/agents" : "/p/$project/packages"}
											params={{ project }}
											className="underline decoration-1 underline-offset-4 hover:decoration-2"
										>
											{label}
										</Link>
									),
									templates: (label) => (
										<Link
											to="/docs/$page"
											params={{ page: "quickstart" }}
											className="underline decoration-1 underline-offset-4 hover:decoration-2"
										>
											{label}
										</Link>
									),
									docs: (
										<Link
											to="/docs"
											className="underline decoration-1 underline-offset-4 hover:text-ink-subtle"
										>
											开发文档
										</Link>
									),
									quickstart: (
										<Link
											to="/docs/$page"
											params={{ page: "quickstart" }}
											className="underline decoration-1 underline-offset-4 hover:text-ink-subtle"
										>
											快速开始
										</Link>
									),
								}}
							/>
						)
					}
				>
					{() =>
						visible.length === 0 ? (
							<Panel>
								<EmptyState
									icon={<SearchIcon />}
									title="没有匹配的场景"
									description="换个关键词，或清除筛选条件。"
								>
									<Button onClick={clearFilters}>清除筛选</Button>
								</EmptyState>
							</Panel>
						) : view === "table" ? (
							<Panel>
								<ScenarioTable scenarios={visible} />
							</Panel>
						) : (
							<ScenarioCards
								scenarios={visible}
								favorites={favSet}
								onToggleFavorite={favorites.toggle}
							/>
						)
					}
				</QueryView>
			</ScenarioRunDrawer>
		</Page>
	);
}
