import type { DocPageView } from "@sfly/schema";

/**
 * 04-L「开发文档」的纯数据与布局规格（docs/design/iris/M4-spec/pages-admin.md 第 14 节，Wave 3 三栏 Wiki）：
 * 左侧目录 240 + 间距 16 + 中间正文列（最宽 920，段落本身限可读宽 42em = 588px，行高 22px，docs/DESIGN-SYSTEM.md §3.4）
 * + 间距 16 + 右侧本页目录 220（2xl 宽屏才显示）。
 * 目录按四组（开始 / 节点 SDK / CLI 参考 / 参考）归并控制面 pages.json 的页；页头「下载 OpenAPI 规范」指向控制面真实提供的文档文件。
 */
export const DOCS_TOC_WIDTH = 240;
export const DOCS_ARTICLE_WIDTH = 920;
export const DOCS_OUTLINE_WIDTH = 220;
export const DOCS_GAP_PX = 16;

/**
 * Tailwind 类不能拼字符串（扫描源码找不到动态类），这里把上面的值写成字面量：240px / 920px / 220px / gap-4（16px）。
 * 1280 及以上两栏（目录 + 正文列）；1536（2xl）及以上三栏（目录 + 正文列 + 本页目录）。
 */
export const DOCS_LAYOUT_CLASS =
	"xl:grid xl:grid-cols-[240px_minmax(0,920px)] xl:items-start xl:gap-4 2xl:grid-cols-[240px_minmax(0,1fr)_220px]";

export const DOCS_SUBTITLE = "接入指南 · 节点 SDK · CLI 参考";

/**
 * 页头「下载 OpenAPI 规范」。仓库和控制面目前没有独立的 OpenAPI 规范文件（openapi.json 不存在），
 * 唯一真实提供的 API 文档文件是 docs/guide/api-client.md（控制面在 `/docs/api-client.md` 原样提供）；
 * 入口指向它，不编造地址。以后控制面生成 OpenAPI 规范时只改这一处。
 */
export const OPENAPI_DOWNLOAD = {
	label: "下载 OpenAPI 规范",
	href: "/docs/api-client.md",
	filename: "api-client.md",
} as const;

export interface DocGroup {
	id: string;
	heading: string;
	pages: DocPageView[];
}

/** 设计稿的四组目录项对应的真实 slug（现有页面来自控制面 docs/guide/pages.json，不改文档内容）。 */
const GROUP_ORDER: readonly { id: string; heading: string; slugs: readonly string[] }[] = [
	{
		id: "start",
		heading: "开始",
		slugs: ["quickstart", "install-agent", "deploy", "init-project"],
	},
	{
		id: "sdk",
		heading: "节点 SDK",
		slugs: [
			"sdk-reference",
			"local-debug",
			"integration",
			"subflows",
			"standard-nodes",
			"cross-agent-files",
		],
	},
	{ id: "cli", heading: "CLI 参考", slugs: ["platform-cli", "publish", "run-scenario"] },
	{ id: "reference", heading: "参考", slugs: ["feishu-notify", "api-client", "migrate-0-6"] },
];

const MORE_GROUP = { id: "more", heading: "更多" } as const;

/** 控制面给的页按四组归并：组顺序固定，组内保持 pages.json 的顺序；空组不出现，不认识的 slug 进「更多」。 */
export function groupDocs(pages: readonly DocPageView[]): DocGroup[] {
	const placed = new Set<string>();
	const groups: DocGroup[] = [];
	for (const group of GROUP_ORDER) {
		const members = pages.filter((p) => group.slugs.includes(p.slug));
		for (const member of members) placed.add(member.slug);
		if (members.length > 0) groups.push({ id: group.id, heading: group.heading, pages: members });
	}
	const rest = pages.filter((p) => !placed.has(p.slug));
	if (rest.length > 0) groups.push({ ...MORE_GROUP, pages: rest });
	return groups;
}

/** 当前页标题：目录里有就用目录标题，没有（例如未知页）就用 slug。 */
export function docTitle(pages: readonly DocPageView[], slug: string): string {
	return pages.find((p) => p.slug === slug)?.title ?? slug;
}

/** 正文顶部的面包屑：`开发文档 / 页标题`。 */
export function docsCrumb(title: string): string {
	return `开发文档 / ${title}`;
}

/**
 * 文档链接 → 前端地址；不是文档链接时为 undefined。
 * 文档之间写相对的 `<slug>.md`（curl 读原文时也能按相对地址找到），这里换成文档页 `/docs/<slug>`，`#锚点`原样保留。
 */
export function docHref(href: string): string | undefined {
	const match = /^(?:\.\/|\/docs\/)?([a-z0-9][a-z0-9-]*)\.md(#.*)?$/.exec(href);
	return match ? `/docs/${match[1]}${match[2] ?? ""}` : undefined;
}

/**
 * 文档里的一个标题（Markdown 的 h1–h4）：级别、纯文字和锚点 id。
 * 一级标题是页名，本页目录（{@link docOutline}）只列二、三级；所有标题都带 id，文档间 `xxx.md#锚点` 的链接才落得到。
 */
export interface DocHeading {
	depth: 1 | 2 | 3 | 4;
	text: string;
	id: string;
}

/**
 * 标题文字 → 锚点 id，和 GitHub 的标题锚点一致（文档里已有的 `deploy.md#反向代理`、`publish.md#需要的-sdk-版本` 都按这个写）：
 * 转小写，去掉字母、数字、下划线、连字符和空格之外的标点符号，空格换成连字符，中文原样保留。
 * 例：「需要的 SDK 版本」→ `需要的-sdk-版本`，「从 0.3.0 升级」→ `从-030-升级`。
 */
export function headingSlug(text: string): string {
	return text
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
		.replace(/ /g, "-");
}

/** 标题里的行内 Markdown（代码、链接、强调）还原成纯文字：锚点按看得见的字算。 */
function headingPlainText(raw: string): string {
	return raw
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/\*\*?([^*]+)\*\*?/g, "$1")
		.replace(/~~([^~]+)~~/g, "$1")
		.trim();
}

const HEADING_LINE = /^(#{1,4})\s+(.+?)\s*#*\s*$/;
const FENCE_LINE = /^\s*(```|~~~)/;

/**
 * 从 Markdown 原文里取标题（h1–h4），跳过围栏代码块里的 `#` 注释。同一篇里重名的标题按 GitHub 的写法依次加 `-1`、`-2`。
 * 标题的 id 和 {@link Markdown} 渲染出来的标题上的 id 必须一致（两处都用 {@link headingSlug} 和同样的去重顺序）。
 */
export function docHeadings(source: string): DocHeading[] {
	const headings: DocHeading[] = [];
	const seen = new Map<string, number>();
	let fenced = false;
	let fence = "";
	for (const line of source.split(/\r?\n/)) {
		const fenceMatch = FENCE_LINE.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1] as string;
			if (!fenced) {
				fenced = true;
				fence = marker;
			} else if (marker === fence) {
				fenced = false;
			}
			continue;
		}
		if (fenced) continue;
		const match = HEADING_LINE.exec(line);
		if (!match) continue;
		const depth = match[1]?.length as 1 | 2 | 3 | 4;
		const text = headingPlainText(match[2] as string);
		const base = headingSlug(text);
		const count = seen.get(base) ?? 0;
		seen.set(base, count + 1);
		const id = count === 0 ? base : `${base}-${count}`;
		headings.push({ depth, text, id });
	}
	return headings;
}

/** 本页目录：只取二、三级标题（h2 / h3）。 */
export function docOutline(source: string): DocHeading[] {
	return docHeadings(source).filter((h) => h.depth === 2 || h.depth === 3);
}

/** 目录里按关键字筛（文档搜索）：匹配标题或 slug，不区分大小写；空关键字原样返回；没有匹配的组丢掉。 */
export function filterDocGroups(groups: readonly DocGroup[], query: string): DocGroup[] {
	const needle = query.trim().toLowerCase();
	if (needle === "") return groups.map((g) => ({ ...g, pages: [...g.pages] }));
	return groups
		.map((group) => ({
			...group,
			pages: group.pages.filter(
				(p) => p.title.toLowerCase().includes(needle) || p.slug.toLowerCase().includes(needle),
			),
		}))
		.filter((group) => group.pages.length > 0);
}
