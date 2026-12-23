import { fixed, type TextPart, untrusted } from "#/lib/untrusted-text";

/**
 * 04-A / 04-B 场景列表的纯函数（#1405）：筛选 chip 的开关与计数、版本 tag、排序、名称截断规则、
 * 空态准备项与模板链。组件只负责摆放，规则都收在这里，单测直接测这一层。
 */

/** 列表页用到的场景字段（OrchestrationSummary 结构上满足它；单测只造这几个字段）。 */
export interface ScenarioLike {
	id: string;
	name: string;
	head_version: number;
	updated_at: string;
	last_run: { started_at: string } | null;
}

type Versioned = Pick<ScenarioLike, "id" | "head_version">;

export type ScenarioFilter = "all" | "draft" | "published" | "favorite";
export type ScenarioSort = "updated" | "last_run" | "name";
export type VersionState = "draft" | "published";

/** 筛选 chip 的顺序（04-A）：全部 → 草稿 → 已发布 → 收藏，单选。 */
const SCENARIO_FILTER_ORDER = ["all", "draft", "published", "favorite"] as const;

const SCENARIO_FILTER_LABEL: Record<ScenarioFilter, string> = {
	all: "全部",
	draft: "草稿",
	published: "已发布",
	favorite: "收藏",
};

export const SCENARIO_SORT_OPTIONS: readonly { value: ScenarioSort; label: string }[] = [
	{ value: "updated", label: "最近更新" },
	{ value: "last_run", label: "最近运行" },
	{ value: "name", label: "名称" },
];

/**
 * 版本 tag（04-A）的状态：后端没有单独的「发布」动作，只有已保存的版本号 `head_version`（0 = 从未保存过）。
 * 这里按「保存过版本 = 已发布，从未保存过 = 草稿」近似，文案沿用现有「未保存」/「vN」。
 */
export function versionState(s: Pick<ScenarioLike, "head_version">): VersionState {
	return s.head_version === 0 ? "draft" : "published";
}

export function versionTagText(s: Pick<ScenarioLike, "head_version">): string {
	return s.head_version === 0 ? "未保存" : `v${s.head_version}`;
}

function matchesScenarioFilter(
	s: Versioned,
	filter: ScenarioFilter,
	favorites: ReadonlySet<string>,
): boolean {
	switch (filter) {
		case "all":
			return true;
		case "draft":
			return versionState(s) === "draft";
		case "published":
			return versionState(s) === "published";
		case "favorite":
			return favorites.has(s.id);
	}
}

export function filterScenarios<T extends Versioned>(
	scenarios: readonly T[],
	filter: ScenarioFilter,
	favorites: ReadonlySet<string>,
): T[] {
	return scenarios.filter((s) => matchesScenarioFilter(s, filter, favorites));
}

export interface ScenarioFilterChip {
	id: ScenarioFilter;
	label: string;
	count: number;
	pressed: boolean;
}

/** 4 个筛选 chip 的开关与计数：单选，计数按当前结果（搜索、最近运行、Agent 筛选之后）算。 */
export function scenarioFilterChips(
	scenarios: readonly Versioned[],
	active: ScenarioFilter,
	favorites: ReadonlySet<string>,
): ScenarioFilterChip[] {
	return SCENARIO_FILTER_ORDER.map((id) => ({
		id,
		label: SCENARIO_FILTER_LABEL[id],
		count: scenarios.filter((s) => matchesScenarioFilter(s, id, favorites)).length,
		pressed: id === active,
	}));
}

function lastRunTime(s: Pick<ScenarioLike, "last_run">): number {
	const at = s.last_run?.started_at;
	return at ? Date.parse(at) : Number.NEGATIVE_INFINITY;
}

/**
 * 排序（04-A）：最近更新（`updated_at` 降序）/ 最近运行（最近一次运行的开始时间降序，没运行过的排最后）/ 名称。
 * 不改动入参。
 */
export function sortScenarios<T extends Pick<ScenarioLike, "name" | "updated_at" | "last_run">>(
	scenarios: readonly T[],
	sort: ScenarioSort,
): T[] {
	const list = [...scenarios];
	if (sort === "name") list.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
	else if (sort === "last_run") list.sort((a, b) => lastRunTime(b) - lastRunTime(a));
	else list.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
	return list;
}

/** 页头副标题（04-A）：「<项目名> · N 个场景 · M 个草稿 · K 个收藏」；项目名是别人写的，单独成一段。 */
export function scenarioSubtitleParts(
	projectName: string,
	scenarios: readonly Versioned[],
	favorites: ReadonlySet<string>,
): TextPart[] {
	const draft = scenarios.filter((s) => versionState(s) === "draft").length;
	const fav = scenarios.filter((s) => favorites.has(s.id)).length;
	return [
		untrusted(projectName),
		fixed` · `,
		untrusted(String(scenarios.length)),
		fixed` 个场景 · `,
		untrusted(String(draft)),
		fixed` 个草稿 · `,
		untrusted(String(fav)),
		fixed` 个收藏`,
	];
}

/** 空态副标题（04-B）：「<项目名> · 还没有场景」。 */
export function emptySubtitleParts(projectName: string): TextPart[] {
	return [untrusted(projectName), fixed` · 还没有场景`];
}

/**
 * 名称截断规则（04-A）：卡片名称最多 2 行（`line-clamp-2`）；只有内容真的超出了可见高度才给 tooltip。
 * 留 1px 容差：缩放后的亚像素取整会让两行文字的 scrollHeight 比 clientHeight 大一点点。
 */
export const SCENARIO_NAME_MAX_LINES = 2;

export function isNameTruncated(scrollHeight: number, clientHeight: number): boolean {
	if (clientHeight <= 0) return false;
	return scrollHeight > clientHeight + 1;
}

/** 收藏的浏览器本地存储：没有后端接口，收藏只记在这个浏览器里（按项目分开）。 */
const FAVORITES_STORAGE_PREFIX = "sfly.scenario-favorites.";

export function favoritesStorageKey(project: string): string {
	return `${FAVORITES_STORAGE_PREFIX}${project}`;
}

/** 读出来的收藏：只认字符串数组，坏数据当作空。 */
export function parseFavorites(raw: string | null): string[] {
	if (!raw) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((id): id is string => typeof id === "string");
	} catch {
		return [];
	}
}

/** 切换一个场景的收藏：已在里面就移除，不在就加在最后（返回新数组）。 */
export function toggleFavorite(ids: readonly string[], id: string): string[] {
	return ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
}

// ───────────────────────── 04-B 空态：准备项、模板链 ─────────────────────────

interface PrepAgent {
	name: string;
	status: "online" | "offline";
	running_tasks: readonly unknown[];
	info: { slots: number };
}

interface PrepPackage {
	name: string;
	latest_version: string;
	versions: readonly unknown[];
}

export interface ScenarioPrepInput {
	agents: readonly PrepAgent[];
	packages: readonly PrepPackage[];
}

export type PrepFixTarget = "agents" | "packages";

export interface ScenarioPrepItem {
	id: "agent" | "packages" | "versions";
	title: string;
	ready: boolean;
	/** 右侧 mono 说明（已就绪时）；没有可显示的事实时为 null。 */
	meta: TextPart[] | null;
	/** 未就绪时的修复入口（指向 Agent 页或节点包页）。 */
	fix: { label: string; target: PrepFixTarget } | null;
}

/**
 * 空态的三条准备项（04-B）：只用真实数据（agents / packages / versions）。
 * - Agent 在线：取第一台在线 Agent，写「<名字> · 槽位 <占用>/<总数>」（延迟后端没有，不写）；
 * - 节点包已就绪：写「<名字> v<版本> 等 N 个」（只有一个时不写「等」）；
 * - 版本库可用：写已发布的版本总数（空态下没有场景版本，也还没有项目级版本接口，先用节点包的已发布版本数）。
 * 任一条未就绪：meta 为空，右侧换成修复链接。
 */
export function scenarioPrepItems(input: ScenarioPrepInput): ScenarioPrepItem[] {
	const online = input.agents.find((a) => a.status === "online");
	const agent: ScenarioPrepItem = {
		id: "agent",
		title: "Agent 在线",
		ready: online !== undefined,
		meta: online
			? [
					untrusted(online.name),
					fixed` · 槽位 `,
					untrusted(String(online.running_tasks.length)),
					fixed`/`,
					untrusted(String(online.info.slots)),
				]
			: null,
		fix: online ? null : { label: "查看 Agent", target: "agents" },
	};

	const latest = input.packages[0];
	const packages: ScenarioPrepItem = {
		id: "packages",
		title: "节点包已就绪",
		ready: latest !== undefined,
		meta: latest
			? [
					untrusted(latest.name),
					fixed` v`,
					untrusted(latest.latest_version),
					...(input.packages.length > 1
						? [fixed` 等 `, untrusted(String(input.packages.length)), fixed` 个`]
						: []),
				]
			: null,
		fix: latest ? null : { label: "查看节点包", target: "packages" },
	};

	const totalVersions = input.packages.reduce((n, p) => n + p.versions.length, 0);
	const versions: ScenarioPrepItem = {
		id: "versions",
		title: "版本库可用",
		ready: totalVersions > 0,
		meta:
			totalVersions > 0
				? [fixed`已发布 `, untrusted(String(totalVersions)), fixed` 个版本，可随时回滚`]
				: null,
		fix: totalVersions > 0 ? null : { label: "查看节点包", target: "packages" },
	};

	return [agent, packages, versions];
}

export const SCENARIO_EMPTY_TITLE = "还没有场景";

export const SCENARIO_EMPTY_EXPLANATION =
	"场景把节点编排成一次可重复的压测流程：新建后即可保存版本、发起运行，并在运行记录里回看每次结果。";

export const SCENARIO_EMPTY_PREP_LABEL = "开始前，已经为你准备好";

/**
 * 模板文字链（04-B）：「或从模板开始：查看 N 个场景模板」。
 * 现在没有场景模板接口，也没有模板列表页（设计未画）：count 传 null，文案不带数字，链接先指向开发文档的快速开始。
 */
export function scenarioTemplateLinkLabel(count: number | null): string {
	return count === null ? "或从模板开始：查看场景模板" : `或从模板开始：查看 ${count} 个场景模板`;
}

export const SCENARIO_EMPTY_FOOTNOTE_PREFIX = "按 ⌘K 也可以随时新建场景 · 或阅读 ";
