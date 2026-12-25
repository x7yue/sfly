import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DocPageView } from "@sfly/schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { contrast, cssBlock, parseColor } from "#/styles/design-rules-support";
import { CodeBlock } from "@/components/ui/code-block";
import { DocsLayout, DocsOutline, DocsToc, OpenApiDownload } from "./DocsPage";
import { docOutline, groupDocs } from "./docs-model";
import { Markdown } from "./Markdown";

// SSR 渲染不挂路由器：Link 换成只拼 href 的 <a>（真实导航由 e2e 覆盖）。
vi.mock("@tanstack/react-router", () => ({
	Link: ({
		to,
		params,
		children,
		...rest
	}: {
		to: string;
		params?: Record<string, string>;
		children?: React.ReactNode;
		[key: string]: unknown;
	}) => {
		const href = to.replace(/\$(\w+)/g, (_, key: string) => params?.[key] ?? "");
		return createElement("a", { href, ...rest }, children);
	},
	useNavigate: () => () => undefined,
	useRouter: () => ({ history: { push: () => undefined } }),
}));

const page = (slug: string, title: string): DocPageView => ({
	slug,
	title,
	description: `${title} 的说明`,
});

const PAGES: DocPageView[] = [
	page("quickstart", "快速开始"),
	page("install-agent", "安装 Agent"),
	page("sdk-reference", "开发节点（SDK 参考）"),
	page("platform-cli", "用命令行操作平台"),
	page("api-client", "用 API 客户端做自己的页面"),
];

const html = (element: React.ReactElement) => renderToStaticMarkup(element);

/** 找所有匹配的标签（简单属性解析，测试用）。 */
function tags(markup: string, name: string): string[] {
	return markup.match(new RegExp(`<${name}\\b[^>]*>`, "g")) ?? [];
}

describe("#1412 / Wave 3 三栏 Wiki 壳层：目录 240 + 正文 920 + 本页目录 220 + 间距 16", () => {
	it("布局网格用 240 / 920 / 220 / gap-4（16），窄屏目录换成顶部下拉", () => {
		const markup = html(
			createElement(
				DocsLayout,
				{ pages: PAGES, current: "quickstart" },
				createElement("p", null, "正文"),
			),
		);
		expect(markup).toContain("xl:grid-cols-[240px_minmax(0,920px)]");
		expect(markup).toContain("2xl:grid-cols-[240px_minmax(0,1fr)_220px]");
		expect(markup).toContain("xl:gap-4");
		expect(markup).toContain("xl:items-start");
		expect(markup).toContain("max-w-[920px]");
		expect(markup).toContain("2xl:mx-auto");
		expect(markup).toContain("正文");
		// 左侧目录卡片：240 宽（w-60）、sticky、surface + border + r-xl
		const nav = tags(markup, "nav")[0] ?? "";
		expect(nav).toContain('aria-label="文档目录"');
		expect(nav).toContain("xl:w-60");
		expect(nav).toContain("xl:sticky");
		expect(nav).toContain("xl:top-5");
		expect(nav).toContain("rounded-lg");
		expect(nav).toContain("bg-card");
		expect(nav).toContain("border-border");
		expect(nav).toContain("hidden");
		// 窄屏下拉：只在 <1280 出现（xl:hidden），是当前页选择器
		expect(markup).toContain("xl:hidden");
		const select = tags(markup, "select")[0] ?? "";
		expect(select).toContain('aria-label="选择文档"');
		// 目录卡片顶部的搜索框（按 / 聚焦）
		expect(markup).toContain('aria-label="搜索文档"');
		expect(markup).toContain('placeholder="搜索文档"');
	});

	it("右侧本页目录：只有给了标题才列；220 宽、2xl 才显示，链接指向标题 id", () => {
		const outline = docOutline("# 快速开始\n\n## 步骤\n\n### 更多\n\n## 读取原文\n");
		const markup = html(
			createElement(
				DocsLayout,
				{ pages: PAGES, current: "quickstart", outline },
				createElement("p", null, "正文"),
			),
		);
		const nav = tags(markup, "nav").find((n) => n.includes('aria-label="本页目录"')) ?? "";
		expect(nav).toContain("hidden");
		expect(nav).toContain("2xl:sticky");
		expect(nav).toContain("2xl:block");
		expect(nav).toContain("w-[220px]");
		expect(markup).toContain('href="#步骤"');
		expect(markup).toContain('href="#更多"');
		expect(markup).toContain('href="#读取原文"');
		expect(markup).not.toContain('href="#快速开始"');
	});
});

describe("Wave 3 本页目录：高亮当前节", () => {
	it("第一项默认 aria-current=location，其余项没有", () => {
		const headings = docOutline("## 步骤\n\n### 更多\n");
		const markup = html(createElement(DocsOutline, { headings }));
		const links = tags(markup, "a");
		expect(links).toHaveLength(2);
		expect(links[0]).toContain('aria-current="location"');
		expect(links[1]).not.toContain("aria-current");
		expect(markup).toContain("本页目录");
	});
});

describe("#1412 目录：四组标题、当前项 selection 底 + 2px primary 左条（selected-row）+ aria-current", () => {
	it("组标题按 开始 / 节点 SDK / CLI 参考 / 参考 出现", () => {
		const markup = html(createElement(DocsToc, { groups: groupOf(PAGES), current: "quickstart" }));
		const titles = [...markup.matchAll(/<p[^>]*>([^<]+)<\/p>/g)].map((m) => m[1]);
		expect(titles).toEqual(["开始", "节点 SDK", "CLI 参考", "参考"]);
	});

	it("当前项带 aria-current=page 与 selected-row；其余项不带", () => {
		const markup = html(
			createElement(DocsToc, { groups: groupOf(PAGES), current: "platform-cli" }),
		);
		const links = tags(markup, "a");
		const active = links.find((a) => a.includes('href="/docs/platform-cli"')) ?? "";
		const other = links.find((a) => a.includes('href="/docs/quickstart"')) ?? "";
		expect(active).toContain('aria-current="page"');
		expect(active).toContain("selected-row");
		expect(active).toContain("font-medium");
		expect(active).toContain("text-foreground");
		expect(other).not.toContain("aria-current");
		expect(other).not.toContain("selected-row");
		expect(other).toContain("text-ink-subtle");
	});

	it("窄屏下拉的选项按组列出全部页，当前页选中", () => {
		const markup = html(
			createElement(DocsToc, { groups: groupOf(PAGES), current: "sdk-reference" }),
		);
		expect(markup).toContain('<optgroup label="开始">');
		expect(markup).toContain('<optgroup label="节点 SDK">');
		expect(markup).toContain('value="platform-cli"');
		expect(markup).toMatch(/<option[^>]*value="sdk-reference"[^>]*selected/);
	});
});

describe("#1412 页头 OpenAPI 下载入口", () => {
	it("主按钮「下载 OpenAPI 规范」，指向真实文件 /docs/api-client.md，带 download 属性", () => {
		const markup = html(createElement(OpenApiDownload));
		expect(markup).toContain('href="/docs/api-client.md"');
		expect(markup).toContain('download="api-client.md"');
		expect(markup).toContain("下载 OpenAPI 规范");
		expect(markup).toContain("bg-primary");
		expect(markup).toContain("text-primary-foreground");
		expect(markup).toContain('data-slot="openapi-download"');
	});
});

describe("#1412 代码块：高 = 行数 × 20 + 16（对齐 4px 网格）、不自动换行、着色 token", () => {
	it("3 行代码块高 76px，whitespace-pre + overflow-x-auto，没有 whitespace-pre-wrap", () => {
		const markup = html(createElement(CodeBlock, { code: "line1\nline2\nline3\n" }));
		expect(markup).toContain('data-slot="code-block"');
		expect(markup).toContain("height:76px");
		expect(markup).toContain("whitespace-pre");
		expect(markup).toContain("overflow-x-auto");
		expect(markup).toContain("bg-surface-inset");
		expect(markup).toContain("rounded-md");
		expect(markup).toContain("px-3 py-2");
		expect(markup).toContain("text-mono");
		expect(markup).not.toContain("whitespace-pre-wrap");
		// 复制按钮在块里
		expect(markup).toContain('aria-label="复制"');
	});

	it("空代码块按 1 行算高（20 + 16 = 36px）", () => {
		expect(html(createElement(CodeBlock, { code: "" }))).toContain("height:36px");
	});

	it("语法着色：键 running、字符串 ok、数字 warn、注释 muted-foreground、标点 ink-subtle", () => {
		const markup = html(createElement(CodeBlock, { code: '{"n": 2} # 注释' }));
		expect(markup).toContain('data-token="string"');
		expect(markup).toContain('data-token="number"');
		expect(markup).toContain('data-token="comment"');
		expect(markup).toContain('data-token="punct"');
		expect(markup).toContain("text-(--ok)");
		expect(markup).toContain("text-(--warn)");
		expect(markup).toContain("text-muted-foreground");
		expect(markup).toContain("text-ink-subtle");
	});

	it("wrap（```prompt 提示词）才换行、不按行数定高、不着色", () => {
		const markup = html(
			createElement(CodeBlock, { code: "请帮我开发一个 sfly 节点包", wrap: true }),
		);
		expect(markup).toContain("whitespace-pre-wrap");
		expect(markup).toContain("font-sans");
		expect(markup).toContain("text-body");
		expect(markup).not.toContain("height:");
		expect(markup).not.toContain("data-token=");
		expect(markup).toContain("bg-surface-inset");
	});

	it("语法色在 surface-inset 底上全部 ≥ 4.5（tokens.css 单一深色主题）", () => {
		const tokensCss = readFileSync(join(import.meta.dirname, "../styles/tokens.css"), "utf8");
		const root = cssBlock(tokensCss, ":root");
		const value = (name: string) =>
			new RegExp(`(?:^|[\\s;])--${name}\\s*:\\s*([^;]+);`).exec(root)?.[1]?.trim() ?? "";
		const inset = parseColor(value("surface-inset"));
		const fails: string[] = [];
		for (const fg of ["running", "ok", "warn", "muted-foreground", "ink-subtle", "foreground"]) {
			const v = contrast(parseColor(value(fg)), inset);
			if (v < 4.5) fails.push(`${fg} on surface-inset = ${v.toFixed(2)}`);
		}
		expect(fails).toEqual([]);
		expect(contrast(parseColor("#000000"), parseColor("#000000"))).toBe(1);
	});
});

describe("#1412 Markdown：代码块换用 #1399、锚点与链接保留", () => {
	it("```sh 代码块不换行、按行数定高；```prompt 提示词换行", () => {
		const sh = html(createElement(Markdown, { source: "```sh\necho 1\necho 2\n```\n" }));
		expect(sh).toContain('data-slot="code-block"');
		expect(sh).toContain("height:56px");
		expect(sh).not.toContain("whitespace-pre-wrap");
		const prompt = html(createElement(Markdown, { source: "```prompt\n请帮我开发\n```\n" }));
		expect(prompt).toContain("whitespace-pre-wrap");
		expect(prompt).not.toContain("height:");
	});

	it("文档间链接保留 #锚点，指向 /docs/<slug>#锚点", () => {
		const markup = html(
			createElement(Markdown, {
				source: "见 [安装步骤](install-agent.md#install) 和 [外链](https://example.com)。",
			}),
		);
		expect(markup).toContain('href="/docs/install-agent#install"');
		expect(markup).toContain('href="https://example.com"');
	});
});

const groupOf = groupDocs;
