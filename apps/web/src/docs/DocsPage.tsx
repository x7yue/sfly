import { type DocPageView, docsApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { EmptyState, ErrorState, QueryView } from "#/components/feedback/states";
import { Page, PageHeader, Panel } from "#/components/page";
import { apiQuery, apiTextQuery } from "#/lib/api";
import { cn } from "#/lib/cn";
import { PAGE } from "#/lib/copy";
import { INLINE_LINK } from "#/lib/inline-link";
import { buttonVariants } from "@/components/ui/button";
import { BookOpenIcon, DownloadIcon } from "@/components/ui/icon";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import {
	DOCS_LAYOUT_CLASS,
	DOCS_SUBTITLE,
	type DocGroup,
	docsCrumb,
	docTitle,
	groupDocs,
	OPENAPI_DOWNLOAD,
} from "./docs-model";
import { Markdown } from "./Markdown";

/**
 * 「开发文档」页（ADR 0013，04-L）：左侧是文档目录（240 宽卡片，四组：开始 / 节点 SDK / CLI 参考 / 参考），
 * 右侧渲染一页的 Markdown 原文（正文列 836；控制面已替换占位符，与 AI 编程助手用 curl 读到的相同）。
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
					const title = docTitle(pages, current);
					return (
						<DocsLayout pages={pages} current={current}>
							<DocArticle slug={current} title={title} />
						</DocsLayout>
					);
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

/** 04-L 两栏壳层：左目录 240（sticky）+ 间距 16 + 正文列 836；窄屏目录换成顶部下拉、正文通栏。 */
export function DocsLayout({
	pages,
	current,
	children,
}: {
	pages: readonly DocPageView[];
	current: string;
	children?: ReactNode;
}) {
	return (
		<div className={DOCS_LAYOUT_CLASS}>
			<DocsToc groups={groupDocs(pages)} current={current} />
			<div className="min-w-0">{children}</div>
		</div>
	);
}

/** 目录：≥1280 是左侧 240 卡片；更窄时收起为顶部下拉（当前页选择器）。 */
export function DocsToc({ groups, current }: { groups: readonly DocGroup[]; current: string }) {
	const navigate = useNavigate();
	return (
		<>
			<nav
				aria-label="文档目录"
				className="hidden rounded-lg border border-border bg-card p-3 xl:sticky xl:top-5 xl:block xl:w-60 xl:self-start"
			>
				{groups.map((group) => (
					<div key={group.id} className="pb-3 last:pb-0">
						<p className="m-0 px-1 pt-1 pb-1.5 text-caption font-medium text-muted-foreground">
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
				))}
			</nav>
			<div className="xl:hidden">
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

function DocArticle({ slug, title }: { slug: string; title: string }) {
	const doc = useQuery(apiTextQuery(docsApi.page, { params: { page: slug } }));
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
