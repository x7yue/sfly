import { useRouter } from "@tanstack/react-router";
import { isValidElement, useMemo, useRef } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "#/lib/cn";
import { INLINE_LINK } from "#/lib/inline-link";
import { CodeBlock } from "@/components/ui/code-block";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { docHeadings, docHref } from "./docs-model";

/**
 * 用户文档的 Markdown 渲染（ADR 0013）：标题、段落、列表、表格（GFM）、引用、行内代码、链接和代码块。
 * 代码块用 #1399 的 CodeBlock（语法着色、按行数定高、不换行横向滚动、带复制按钮）；不渲染原始 HTML。
 *
 * 链接：文档之间写相对的 `<slug>.md`（curl 读原文时也能按相对地址找到），这里换成文档页 `/docs/<slug>`；
 * 以 `/` 开头的是前端页面，在应用内跳转；其余（http 等）在新窗口打开。
 */
export function Markdown({ source }: { source: string }) {
	// 标题的 id 和本页目录（docHeadings）共用同一份从原文取出来的顺序：文档间 `xxx.md#锚点` 的链接能落到标题上，
	// 本页目录的跳转和高亮也按同一个 id 找元素。
	const ids = useMemo(() => docHeadings(source).map((heading) => heading.id), [source]);
	const cursor = useRef(0);
	cursor.current = 0;
	const components = useMemo(() => buildComponents(() => ids[cursor.current++]), [ids]);
	return (
		<ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
			{source}
		</ReactMarkdown>
	);
}

function DocLink({ href = "", children }: { href?: string; children?: React.ReactNode }) {
	const router = useRouter();
	const internal = docHref(href) ?? (href.startsWith("/") ? href : undefined);
	if (internal === undefined) {
		return (
			<a href={href} target="_blank" rel="noreferrer" className={INLINE_LINK}>
				{children}
			</a>
		);
	}
	return (
		<a
			href={internal}
			className={INLINE_LINK}
			onClick={(event) => {
				if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
				event.preventDefault();
				router.history.push(internal);
			}}
		>
			{children}
		</a>
	);
}

/** 代码块的文字：`<pre><code>…</code></pre>`，去掉末尾的换行。 */
/** 代码块的语言（```后面的标记）；react-markdown 写在 <code> 的 className 上：language-xxx。 */
function codeLanguage(children: React.ReactNode): string | undefined {
	if (!isValidElement<{ className?: string }>(children)) return undefined;
	return /\blanguage-(\S+)/.exec(children.props.className ?? "")?.[1];
}

function codeText(children: React.ReactNode): string {
	const code = isValidElement<{ children?: React.ReactNode }>(children)
		? children.props.children
		: children;
	return String(code ?? "").replace(/\n$/, "");
}

// 长文档的正文栏宽 42em（14px 正文下 588px）、行高 22px（leading-5.5）：比全局 text-body 的 14/20 松一档，读长段落不累。
const PROSE = "max-w-[42em] leading-5.5 text-pretty";

// 字号按 docs/design/iris/M4-spec/SPEC.md 的 3.2 与 pages-admin.md 的 14「开发文档」：h1 section 20/28 600 · h2 lead 16/24 500 · h3 body-strong 14/22 500 · h4 meta 13/18 500。
// 标题 id 由 seq 依次取（与 docHeadings 的抽取顺序一致）；scroll-mt-6 让锚点跳到标题时不被吸顶的界面盖住。
function buildComponents(seq: () => string | undefined): Components {
	return {
		h1: ({ children }) => (
			<h1 id={seq()} className="m-0 mb-4 scroll-mt-6 text-section">
				{children}
			</h1>
		),
		h2: ({ children }) => (
			<h2 id={seq()} className="mt-8 mb-3 scroll-mt-6 border-b border-border pb-2 text-lead">
				{children}
			</h2>
		),
		h3: ({ children }) => (
			<h3 id={seq()} className="mt-6 mb-2 scroll-mt-6 text-body-strong">
				{children}
			</h3>
		),
		h4: ({ children }) => (
			<h4 id={seq()} className="mt-4 mb-2 scroll-mt-6 text-meta font-medium text-ink-subtle">
				{children}
			</h4>
		),
		p: ({ children }) => <p className={cn("my-3", PROSE)}>{children}</p>,
		ul: ({ children }) => (
			<ul className="my-3 list-disc space-y-1 pl-5 marker:text-muted-foreground [&_ol]:my-1 [&_ul]:my-1">
				{children}
			</ul>
		),
		ol: ({ children }) => (
			<ol className="my-3 list-decimal space-y-1 pl-5 marker:text-muted-foreground [&_ol]:my-1 [&_ul]:my-1">
				{children}
			</ol>
		),
		li: ({ children }) => <li className={PROSE}>{children}</li>,
		blockquote: ({ children }) => (
			<blockquote className="my-3 max-w-[42em] border-l-2 border-border-strong pl-3 leading-5.5 text-ink-subtle [&>p]:my-1">
				{children}
			</blockquote>
		),
		hr: () => <hr className="my-6 border-0 border-t border-border" />,
		a: ({ href, children }) => <DocLink href={href}>{children}</DocLink>,
		strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
		code: ({ children }) => (
			<code className="rounded-md bg-secondary px-1 py-px font-mono text-mono text-foreground in-[h1]:bg-transparent in-[h1]:px-0 in-[h1]:text-lead in-[h2]:bg-transparent in-[h2]:px-0 in-[h2]:text-body in-[h3]:bg-transparent in-[h3]:px-0 in-[h3]:text-mono-sm in-[h4]:bg-transparent in-[h4]:px-0 in-[h4]:text-mono-sm">
				{children}
			</code>
		),
		// ```prompt：给人读、复制给 AI 编程助手的提示词，自动换行；其余代码块（命令、目录树、编排示意）不换行。
		pre: ({ children }) => (
			<CodeBlock
				code={codeText(children)}
				wrap={codeLanguage(children) === "prompt"}
				className="my-3"
			/>
		),
		table: ({ children }) => (
			<div className="my-3 overflow-hidden rounded-lg border border-border">
				<Table scroll="x">{children}</Table>
			</div>
		),
		thead: ({ children }) => <TableHeader>{children}</TableHeader>,
		tbody: ({ children }) => <TableBody>{children}</TableBody>,
		tr: ({ children }) => <TableRow>{children}</TableRow>,
		th: ({ children }) => <TableHead>{children}</TableHead>,
		td: ({ children }) => <TableCell>{children}</TableCell>,
	};
}
