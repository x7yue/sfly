import type { OrchestrationSummary, PackageSummary, PackageVersionSummary } from "@sfly/schema";
import { formatBytes, formatDateTime } from "#/lib/format";
import { compareVersions } from "#/lib/package-versions";
import { type FixedPart, fixed, type TextPart, untrusted } from "#/lib/untrusted-text";

/** 带系统数字的固定文案（fixed 模板串不能插值）：数字来自接口或计数，不是成员写的文字。 */
const literal = (text: string): FixedPart => ({ fixed: text }) as FixedPart;

/**
 * 04-F 节点包管理（docs/design/iris/M4-spec/pages-admin.md「04-F · 节点包管理」）的纯数据与文案：
 * 包表行、选中态、页头副题、详情三 tab、版本行、概览 KV、场景引用、空态与导入弹窗文案，
 * 以及「旧能力 → 新入口」对照表。组件只摆布它们，口径和文案在这里单测。
 */

// ───────────────────────── 包表 ─────────────────────────

export interface PackageRow {
	name: string;
	/** 包名与最新版本粘在一起：「flow-core v1.2.0」。 */
	label: string;
	/** 最新版本号。 */
	version: string;
	public: boolean;
	sourceLabel: "本项目" | "公共项目";
	/** 引用数：所有版本的场景锁定数相加。 */
	refs: number;
	/** 最新版本的节点类型数。 */
	nodes: number;
	/** 最近更新时间（所有版本里最晚的发布时间），已格式化。 */
	updatedAt: string;
}

/** 引用计数：所有版本的场景锁定数相加；没有版本时为 0。 */
export function packageRefCount(pkg: PackageSummary): number {
	return pkg.versions.reduce((n, v) => n + v.locked_orchestrations, 0);
}

function latestPublished(pkg: PackageSummary): string | null {
	let latest: string | null = null;
	for (const v of pkg.versions) {
		if (latest === null || Date.parse(v.published_at) > Date.parse(latest)) latest = v.published_at;
	}
	return latest;
}

/** 包表行：本项目在前、公共项目在后，同组保持接口给的顺序。 */
export function packageRows(packages: readonly PackageSummary[], now: Date): PackageRow[] {
	const rows = packages.map((pkg): PackageRow => {
		const latest = pkg.versions.find((v) => v.version === pkg.latest_version) ?? pkg.versions[0];
		const updated = latestPublished(pkg);
		return {
			name: pkg.name,
			label: `${pkg.name} v${pkg.latest_version}`,
			version: pkg.latest_version,
			public: pkg.public,
			sourceLabel: pkg.public ? "公共项目" : "本项目",
			refs: packageRefCount(pkg),
			nodes: latest?.nodes.length ?? 0,
			updatedAt: updated === null ? "—" : formatDateTime(updated, now),
		};
	});
	return [...rows.filter((r) => !r.public), ...rows.filter((r) => r.public)];
}

/** 默认选中第一个包；name 命中时选中它；找不到时退回第一个；没有包时没有选中。 */
export function selectPackage(
	rows: readonly PackageRow[],
	name: string | undefined,
): PackageRow | undefined {
	if (name !== undefined) {
		const hit = rows.find((r) => r.name === name);
		if (hit) return hit;
	}
	return rows[0];
}

/** 页头副题：「<项目> · 2 个已安装 · 本项目 1 · 公共项目 1」。 */
export function packageHeaderSubtitle(
	project: string,
	packages: readonly PackageSummary[],
): TextPart[] {
	const pub = packages.filter((p) => p.public).length;
	const local = packages.length - pub;
	return [
		untrusted(project),
		fixed` · `,
		literal(`${packages.length} 个已安装 · 本项目 ${local} · 公共项目 ${pub}`),
	];
}

// ───────────────────────── 详情三 tab ─────────────────────────

export type PackageTabId = "overview" | "versions" | "refs";

export interface PackageTab {
	id: PackageTabId;
	label: string;
	count: number | undefined;
}

const PACKAGE_TAB_IDS: readonly PackageTabId[] = ["overview", "versions", "refs"];

export function isPackageTab(value: unknown): value is PackageTabId {
	return typeof value === "string" && (PACKAGE_TAB_IDS as readonly string[]).includes(value);
}

/** 三 tab：概览 / 版本 N / 引用 N（版本数是全部版本，引用数是场景锁定数之和）。 */
export function packageTabs(pkg: PackageSummary): PackageTab[] {
	return [
		{ id: "overview", label: "概览", count: undefined },
		{ id: "versions", label: "版本", count: pkg.versions.length },
		{ id: "refs", label: "引用", count: packageRefCount(pkg) },
	];
}

/** sha256 短码：前 4 位 + … + 后 4 位；不足 9 位原样显示。 */
export function shaShort(sha: string): string {
	return sha.length <= 8 ? sha : `${sha.slice(0, 4)}…${sha.slice(-4)}`;
}

export interface VersionRow {
	version: string;
	isCurrent: boolean;
	isLatest: boolean;
	locked: number;
	lockedText: string;
	size: string;
	sha: string;
	shaFull: string;
	publishedAt: string;
}

function lockedText(locked: number): string {
	return locked > 0 ? `${locked} 个场景锁定了这个版本` : "没有场景锁定这个版本";
}

/** 版本行：按版本号从新到旧；没有传当前版本时当前是最新版本。 */
export function versionRows(
	pkg: PackageSummary,
	currentVersion: string | undefined,
	now: Date,
): VersionRow[] {
	const current = currentVersion ?? pkg.latest_version;
	return [...pkg.versions]
		.sort((a, b) => compareVersions(b.version, a.version))
		.map((v) => ({
			version: v.version,
			isCurrent: v.version === current,
			isLatest: v.version === pkg.latest_version,
			locked: v.locked_orchestrations,
			lockedText: lockedText(v.locked_orchestrations),
			size: formatBytes(v.size),
			sha: shaShort(v.sha256),
			shaFull: v.sha256,
			publishedAt: formatDateTime(v.published_at, now),
		}));
}

export interface OverviewRow {
	label: string;
	value: TextPart[];
	/** 悬停时给出的完整值（目前只有来源行的完整 sha256）。 */
	title?: string;
}

/** 概览 KV：包 ID、来源（含 sha256 短码）、发布时间与版本、大小。 */
export function packageOverview(
	pkg: PackageSummary,
	version: PackageVersionSummary | undefined,
	now: Date,
): OverviewRow[] {
	const source = pkg.public ? "公共项目" : "本项目";
	const sha = version ? ` · sha256:${shaShort(version.sha256)}` : "";
	const published = version
		? `${formatDateTime(version.published_at, now)} · v${version.version}`
		: "—";
	return [
		{ label: "包 ID", value: [untrusted(pkg.name)] },
		{ label: "来源", value: [literal(`${source}${sha}`)], title: version?.sha256 },
		{ label: "发布时间", value: [literal(published)] },
		{ label: "大小", value: [literal(version ? formatBytes(version.size) : "—")] },
	];
}

export interface PackageReference {
	orchestrationId: string;
	name: string;
	/** 场景最新版本号，写成 `v12`。 */
	version: string;
}

/**
 * 场景引用：场景最新版本锁定的包版本里有这个包名就算引用；不引用的不列。
 * `heads` 与 `orchestrations` 一一对应，还没取到最新版本时为 undefined。
 */
export function packageReferences(
	pkgName: string,
	orchestrations: readonly OrchestrationSummary[],
	heads: readonly (Record<string, string> | undefined)[],
): PackageReference[] {
	const refs: PackageReference[] = [];
	orchestrations.forEach((o, i) => {
		const locked = heads[i]?.[pkgName];
		if (locked !== undefined) {
			refs.push({ orchestrationId: o.id, name: o.name, version: `v${o.head_version}` });
		}
	});
	return refs;
}

// ───────────────────────── 空态与导入 ─────────────────────────

export const PACKAGES_EMPTY = {
	title: "还没有发布节点包",
	description:
		"用 sfly init 创建节点包目录、写好节点后，在节点包目录里运行 uv run sfly publish 发布。",
} as const;

export const PACKAGES_IMPORT = {
	title: "导入节点包",
	description:
		"节点包从命令行发布到控制面：在节点包目录里运行下面的命令，发布后回到本页刷新即可看到。",
	command: "uv run sfly publish",
} as const;

// ───────────────────────── 「旧能力 → 新入口」对照表 ─────────────────────────

export const PACKAGE_ENTRY_IDS = [
	"package-list",
	"package-detail",
	"node-types",
	"versions",
	"version-url",
	"locked-count",
	"public-badge",
	"keyboard-nav",
	"empty-state",
	"error-retry",
	"sha256",
	"import-entry",
] as const;

type PackageEntryId = (typeof PACKAGE_ENTRY_IDS)[number];

export interface PackageEntryMapping {
	id: PackageEntryId;
	old: string;
	now: string;
}

export const PACKAGE_ENTRY_MAP: readonly PackageEntryMapping[] = [
	{
		id: "package-list",
		old: "左侧「节点包」列表（本项目 / 公共项目分组，显示节点类型数与场景锁定数）",
		now: "页头下方的节点包表（本项目在前、公共项目在后；列：包名与版本、来源、引用数）。宽屏（≥1536）是主从分栏：左侧 380 列表、右侧详情工作区，选中行直接联动右侧详情；窄屏上下排",
	},
	{
		id: "package-detail",
		old: "右侧详情面板（包名、版本徽标、sha256、节点类型、版本）",
		now: "右侧（窄屏在列表下方）详情面板（aria-label「<包名> 详情」），三 tab：概览 / 版本 / 引用",
	},
	{
		id: "node-types",
		old: "详情里的「节点类型」表（节点类型 / 输入 / 输出 / 指标与图表、* 必填说明、悬浮提示）",
		now: "详情「概览」tab 里的「节点类型」表（原表与悬浮提示保留）",
	},
	{
		id: "versions",
		old: "详情里的「版本」表（版本 / 发布时间 / 大小 / 场景锁定，链接可切换当前版本）",
		now: "详情「版本」tab 的版本行：版本、当前/最新标签、发布时间、大小、sha256 短码、场景锁定说明；点击版本或「设为当前」切换",
	},
	{
		id: "version-url",
		old: "地址栏 ?name=<包名>&version=<版本> 记录选中的包与版本",
		now: "保留 ?name 与 ?version，新增 &tab=overview|versions|refs 记录详情 tab；切换包时重置 version",
	},
	{
		id: "locked-count",
		old: "版本行上的「N 个场景锁定了这个版本 / 没有场景锁定这个版本」与列表里的「N 个场景锁定」",
		now: "包表「引用数」列（各版本锁定数之和）、「版本」tab 每行的锁定说明、「引用」tab 的场景清单与计数",
	},
	{
		id: "public-badge",
		old: "包名旁「公共项目」徽标与悬浮说明",
		now: "包表「来源」列与详情概览的元信息条「来源」：本项目 / 公共项目（选中行以 KindChip 选中态标出）",
	},
	{
		id: "keyboard-nav",
		old: "J / K 在节点包列表里移动，Enter 选中（useListNavigation）",
		now: "J / K 在包表行间移动，Enter 选中（data-list-item 挂在表格行上）",
	},
	{
		id: "empty-state",
		old: "空态：标题「还没有发布节点包」、发布命令与快速开始/发布文档链接",
		now: "空态卡标题「还没有发布节点包」，说明指向 uv run sfly publish 与快速开始文档链接（不写「暂无数据」）",
	},
	{
		id: "error-retry",
		old: "加载失败时显示「无法加载节点包」与「重试」按钮",
		now: "错误面板「无法加载节点包」与「重试」按钮（原样保留）",
	},
	{
		id: "sha256",
		old: "详情里完整显示的 sha256",
		now: "概览元信息条「来源」的 sha256 短码（前 4 位…后 4 位，title 为完整值）与「版本」tab 每行的短码",
	},
	{
		id: "import-entry",
		old: "空态里的发布命令（没有独立导入入口）",
		now: "页头唯一 accent 主按钮「导入节点包」→ 弹窗给出 uv run sfly publish 命令与快速开始/发布文档链接",
	},
];
