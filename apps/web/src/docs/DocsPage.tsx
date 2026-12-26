import { type DocPageView, docsApi } from "@sfly/schema";
import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type MouseEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { EmptyState, ErrorState, QueryView } from "#/components/feedback/states";
import { Page, PageHeader, Panel } from "#/components/page";
import { useShortcut } from "#/components/shortcuts";
import { apiQuery, apiTextQuery } from "#/lib/api";
import { cn } from "#/lib/cn";
import { PAGE } from "#/lib/copy";
import { INLINE_LINK } from "#/lib/inline-link";
import { buttonVariants } from "@/components/ui/button";
import { BookOpenIcon, DownloadIcon } from "@/components/ui/icon";
import { SearchInput } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import {
	DOCS_LAYOUT_CLASS,
	DOCS_SUBTITLE,
	type DocGroup,
	type DocHeading,
	docOutline,
	docsCrumb,
	docTitle,
	filterDocGroups,
	groupDocs,
	OPENAPI_DOWNLOAD,
} from "./docs-model";
import { Markdown } from "./Markdown";

/**
 * 「开发文档」页（ADR 0013，04-L，Wave 3 三栏 Wiki）：左侧是文档目录（240 宽卡片，四组：开始 / 节点 SDK / CLI 参考 / 参考，卡片内有搜索框，按 `/` 聚焦），
 * 中间渲染一页的 Markdown 原文（正文列最宽 920；段落本身限可读宽 42em、行高 22px）；
 * 右侧是 220 宽的本页目录（从当前文档的 h2 / h3 自动提取，2xl 宽屏才显示，点击平滑跳到该节并高亮当前读到的节）。
 * 窄于 1280 时目录收起为顶部的文档选择下拉。`slug` 不传时显示第一页。
 */
export function DocsPage({ slug }: { slug?: string }) {
	const list = useQuery(apiQuery(docsApi.list));
	return (
		<Page>
			<PageHeader title={PAGE.docs} description={DOCS_SUBTITLE} actions={<OpenApiDownload />} />
			<QueryView
				query={list}
				loading={<Skeleton className="h-60" />}
				errorTitle="无法加载文档目录"
				isEmpty={(d) => d.pages.length === 0}
				empty={
					<Panel>
						<EmptyState
							icon={<BookOpenIcon />}
							title="还没有文档"
							description="控制面没有找到用户文档目录（SFLY_DOCS_DIR）。"
						/>
					</Panel>
				}
			>
				{({ pages }) => {
					const current = slug ?? (pages[0] as DocPageView).slug;
					return <DocsBody pages={pages} current={current} />;
				}}
			</QueryView>
		</Page>
	);
}

/** 页头主操作「下载 OpenAPI 规范」：指向控制面真实提供的 API 文档文件（见 docs-model 的 OPENAPI_DOWNLOAD）。 */
export function OpenApiDownload() {
	return (
		<a
			href={OPENAPI_DOWNLOAD.href}
			download={OPENAPI_DOWNLOAD.filename}
			className={buttonVariants({ variant: "primary" })}
			data-slot="openapi-download"
		>
			<DownloadIcon />
			{OPENAPI_DOWNLOAD.label}
		</a>
	);
}

/**
 * 取一页文档的原文：标题给面包屑和文章的可访问名，原文同时喂给 Markdown 渲染与本页目录（h2 / h3）。
 * 取不到（加载中、出错）时本页目录为空，不影响正文区域的加载 / 错误提示。
 */
function DocsBody({ pages, current }: { pages: readonly DocPageView[]; current: string }) {
	const title = docTitle(pages, current);
	const doc = useQuery(apiTextQuery(docsApi.page, { params: { page: current } }));
	const outline = useMemo(() => (doc.data === undefined ? [] : docOutline(doc.data)), [doc.data]);
	return (
		<DocsLayout pages={pages} current={current} outline={outline}>
			<DocArticle slug={current} title={title} doc={doc} />
		</DocsLayout>
	);
}

/**
 * 三栏 Wiki 壳层：左目录 240（sticky）+ 间距 16 + 中间正文列（最宽 920，2xl 下在目录与右侧本页目录之间居中）
 * + 间距 16 + 右侧本页目录 220（2xl 才显示）。窄屏目录换成顶部下拉、正文通栏。
 */
export function DocsLayout({
	pages,
	current,
	outline = [],
	children,
}: {
	pages: readonly DocPageView[];
	current: string;
	outline?: readonly DocHeading[];
	children?: ReactNode;
}) {
	return (
		<div className={DOCS_LAYOUT_CLASS}>
			<DocsToc groups={groupDocs(pages)} current={current} />
			<div className="w-full max-w-[920px] min-w-0 2xl:mx-auto">{children}</div>
			<DocsOutline headings={outline} />
		</div>
	);
}

/** 目录：≥1280 是左侧 240 卡片（顶部搜索框 + 四组页面）；更窄时收起为顶部搜索框 + 下拉（当前页选择器）。 */
export function DocsToc({ groups, current }: { groups: readonly DocGroup[]; current: string }) {
	const navigate = useNavigate();
	const [query, setQuery] = useState("");
	const desktopSearch = useRef<HTMLInputElement>(null);
	const narrowSearch = useRef<HTMLInputElement>(null);
	// 和列表页共用「搜索」快捷键（/）：输入框里打字时不触发（快捷键分发默认跳过可编辑元素）。
	useShortcut("list-search", () => {
		const target =
			desktopSearch.current && desktopSearch.current.offsetParent !== null
				? desktopSearch.current
				: narrowSearch.current;
		target?.focus();
		target?.select();
	});
	const shown = filterDocGroups(groups, query);
	return (
		<>
			<nav
				aria-label="文档目录"
				className="hidden rounded-lg border border-border bg-card p-3 xl:sticky xl:top-5 xl:block xl:w-60 xl:self-start"
			>
				<div className="pb-3">
					<SearchInput
						ref={desktopSearch}
						aria-label="搜索文档"
						placeholder="搜索文档"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
						// 文档目录卡是 16 圆角 + 12 内边距（同心公式 r ≤ max(4, 16 − 12) = 4），搜索框落在卡片的角区里，降到 4。
						className="rounded-sm"
					/>
				</div>
				{shown.length === 0 ? (
					<p className="m-0 px-1 py-2 text-meta text-muted-foreground">没有匹配的文档</p>
				) : (
					shown.map((group) => (
						<div key={group.id} className="pb-3 last:pb-0">
							<p className="m-0 px-1 pt-1 pb-2 text-caption font-medium text-muted-foreground">
								{group.heading}
							</p>
							{group.pages.map((p) => (
								<Link
									key={p.slug}
									to="/docs/$page"
									params={{ page: p.slug }}
									aria-current={p.slug === current ? "page" : undefined}
									className={cn(
										"flex h-8 items-center rounded-sm px-3 text-meta",
										p.slug === current
											? "selected-row font-medium text-foreground hover:bg-selection"
											: "text-ink-subtle hover:bg-secondary hover:text-foreground",
									)}
								>
									{p.title}
								</Link>
							))}
						</div>
					))
				)}
			</nav>
			<div className="flex flex-col gap-2 xl:hidden">
				<SearchInput
					ref={narrowSearch}
					aria-label="搜索文档"
					placeholder="搜索文档"
					value={query}
					onChange={(event) => setQuery(event.target.value)}
				/>
				<NativeSelect
					aria-label="选择文档"
					value={current}
					onChange={(event) => {
						void navigate({ to: "/docs/$page", params: { page: event.target.value } });
					}}
				>
					{groups.map((group) => (
						<optgroup key={group.id} label={group.heading}>
							{group.pages.map((p) => (
								<NativeSelectOption key={p.slug} value={p.slug}>
									{p.title}
								</NativeSelectOption>
							))}
						</optgroup>
					))}
				</NativeSelect>
			</div>
		</>
	);
}

/**
 * 右侧本页目录（2xl 宽屏显示，220 宽）：只列当前文档的 h2 / h3，点一条平滑滚到那个标题（减少动效时直接跳）。
 * 当前读到的节按 Tip 008 的 20% 线算：最后一个顶端在视口 20% 线以上的标题；它的链接带 aria-current="location" 和高亮色。
 * 监听挂在捕获阶段：页面真正的滚动容器是外壳的 main#main，scroll 事件不冒泡，但能捕获到。
 */
export function DocsOutline({ headings }: { headings: readonly DocHeading[] }) {
	const [active, setActive] = useState<string | undefined>(headings[0]?.id);
	useEffect(() => {
		if (headings.length === 0) return;
		const update = () => {
			const line = window.innerHeight * 0.2;
			let current = headings[0]?.id;
			// 文档末尾的内容不够把最后几个标题推过 20% 线：滚到底时把当前节算作最后一个标题。
			const scroller = document.getElementById("main");
			const atBottom =
				scroller !== null &&
				scroller.scrollHeight > scroller.clientHeight &&
				scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
			if (atBottom) {
				current = headings[headings.length - 1]?.id;
			} else {
				for (const heading of headings) {
					const element = document.getElementById(heading.id);
					if (element && element.getBoundingClientRect().top <= line) current = heading.id;
				}
			}
			setActive(current);
		};
		let frame = 0;
		const schedule = () => {
			if (frame !== 0) return;
			frame = requestAnimationFrame(() => {
				frame = 0;
				update();
			});
		};
		update();
		document.addEventListener("scroll", schedule, { capture: true, passive: true });
		window.addEventListener("resize", schedule);
		return () => {
			if (frame !== 0) cancelAnimationFrame(frame);
			document.removeEventListener("scroll", schedule, { capture: true });
			window.removeEventListener("resize", schedule);
		};
	}, [headings]);
	const jump = (event: MouseEvent<HTMLAnchorElement>, id: string) => {
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
			return;
		}
		const element = document.getElementById(id);
		if (!element) return;
		event.preventDefault();
		const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
		element.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
		setActive(id);
	};
	return (
		<nav
			aria-label="本页目录"
			className="hidden w-[220px] 2xl:sticky 2xl:top-5 2xl:block 2xl:self-start"
		>
			<p className="m-0 px-3 pb-2 text-caption font-medium text-muted-foreground">本页目录</p>
			<ul className="m-0 flex list-none flex-col border-l border-border p-0">
				{headings.map((heading) => (
					<li key={heading.id}>
						<a
							href={`#${heading.id}`}
							aria-current={active === heading.id ? "location" : undefined}
							onClick={(event) => jump(event, heading.id)}
							className={cn(
								"-ml-px block border-l-2 py-1 text-caption transition-colors",
								heading.depth === 3 ? "pl-6" : "pl-3",
								active === heading.id
									? "border-(--primary) font-medium text-foreground"
									: "border-transparent text-muted-foreground hover:text-foreground",
							)}
						>
							{heading.text}
						</a>
					</li>
				))}
			</ul>
		</nav>
	);
}

function DocArticle({
	slug,
	title,
	doc,
}: {
	slug: string;
	title: string;
	doc: UseQueryResult<string>;
}) {
	if (doc.data === undefined) {
		if (doc.isError) {
			return <ErrorState title="无法加载文档" error={doc.error} onRetry={() => doc.refetch()} />;
		}
		return <Skeleton className="h-60" />;
	}
	return (
		<Panel>
			<article aria-label={title} className="px-6 py-6">
				<div className="m-0 font-mono text-caption text-muted-foreground">{docsCrumb(title)}</div>
				<Markdown source={doc.data} />
				<p className="mt-8 mb-0 border-t border-border pt-3 text-caption text-muted-foreground">
					Markdown 原文：
					<a href={`/docs/${slug}.md`} className={cn("font-mono", INLINE_LINK)}>
						/docs/{slug}.md
					</a>
				</p>
			</article>
		</Panel>
	);
}
