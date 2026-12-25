import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DocPageView } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	DOCS_ARTICLE_WIDTH,
	DOCS_GAP_PX,
	DOCS_LAYOUT_CLASS,
	DOCS_OUTLINE_WIDTH,
	DOCS_SUBTITLE,
	DOCS_TOC_WIDTH,
	docHeadings,
	docHref,
	docOutline,
	docsCrumb,
	docTitle,
	filterDocGroups,
	groupDocs,
	headingSlug,
	OPENAPI_DOWNLOAD,
} from "./docs-model";

const page = (slug: string, title: string): DocPageView => ({
	slug,
	title,
	description: `${title} 的说明`,
});

const PAGES: DocPageView[] = [
	page("quickstart", "快速开始"),
	page("install-agent", "安装 Agent"),
	page("deploy", "部署控制面"),
	page("init-project", "初始化节点包"),
	page("sdk-reference", "开发节点（SDK 参考）"),
	page("local-debug", "本地调试"),
	page("integration", "联调"),
	page("platform-cli", "用命令行操作平台"),
	page("publish", "发布"),
	page("subflows", "子流程与停止子流程"),
	page("standard-nodes", "标准节点"),
	page("cross-agent-files", "跨 Agent 处理文件"),
	page("run-scenario", "运行场景"),
	page("feishu-notify", "飞书通知"),
	page("api-client", "用 API 客户端做自己的页面"),
];

describe("#1412 / Wave 3 三栏 Wiki 布局规格：目录 240 + 正文列 920 + 本页目录 220 + 间距 16", () => {
	it("目录 240、正文列 920、本页目录 220、间距 16，网格类用这些值（2xl 三栏）", () => {
		expect(DOCS_TOC_WIDTH).toBe(240);
		expect(DOCS_ARTICLE_WIDTH).toBe(920);
		expect(DOCS_OUTLINE_WIDTH).toBe(220);
		expect(DOCS_GAP_PX).toBe(16);
		expect(DOCS_LAYOUT_CLASS).toContain("xl:grid-cols-[240px_minmax(0,920px)]");
		expect(DOCS_LAYOUT_CLASS).toContain("2xl:grid-cols-[240px_minmax(0,1fr)_220px]");
		expect(DOCS_LAYOUT_CLASS).toContain("xl:gap-4");
		expect(DOCS_LAYOUT_CLASS).toContain("xl:items-start");
	});

	it("页头副标题：接入指南 · 节点 SDK · CLI 参考", () => {
		expect(DOCS_SUBTITLE).toBe("接入指南 · 节点 SDK · CLI 参考");
	});

	it("面包屑：开发文档 / 页标题", () => {
		expect(docsCrumb("快速开始")).toBe("开发文档 / 快速开始");
	});
});

describe("#1412 目录分组：四组（开始 / 节点 SDK / CLI 参考 / 参考），组内保持控制面顺序", () => {
	it("把现有的 15 页分进四组，顺序是 开始 → 节点 SDK → CLI 参考 → 参考", () => {
		const groups = groupDocs(PAGES);
		expect(groups.map((g) => g.heading)).toEqual(["开始", "节点 SDK", "CLI 参考", "参考"]);
		expect(groups.map((g) => g.pages.map((p) => p.slug))).toEqual([
			["quickstart", "install-agent", "deploy", "init-project"],
			[
				"sdk-reference",
				"local-debug",
				"integration",
				"subflows",
				"standard-nodes",
				"cross-agent-files",
			],
			["platform-cli", "publish", "run-scenario"],
			["feishu-notify", "api-client"],
		]);
	});

	it("空组不显示；控制面没给全时只列有的页", () => {
		const groups = groupDocs([page("api-client", "API"), page("quickstart", "快速开始")]);
		expect(groups.map((g) => g.heading)).toEqual(["开始", "参考"]);
		expect(groups.map((g) => g.pages.map((p) => p.slug))).toEqual([["quickstart"], ["api-client"]]);
	});

	it("组内按控制面 pages.json 的顺序，不按登记表顺序", () => {
		const groups = groupDocs([
			page("publish", "发布"),
			page("platform-cli", "CLI"),
			page("run-scenario", "运行"),
		]);
		expect(groups).toHaveLength(1);
		expect(groups[0]?.pages.map((p) => p.slug)).toEqual([
			"publish",
			"platform-cli",
			"run-scenario",
		]);
	});

	it("不认识的 slug 放进末尾「更多」组，不丢页", () => {
		const groups = groupDocs([page("quickstart", "快速开始"), page("brand-new", "新文档")]);
		expect(groups.map((g) => g.heading)).toEqual(["开始", "更多"]);
		expect(groups[1]?.pages.map((p) => p.slug)).toEqual(["brand-new"]);
	});
});

describe("#1448 仓库里的全部文档页都落进四组（不落入「更多」）", () => {
	const pagesJson = join(import.meta.dirname, "../../../../docs/guide/pages.json");

	it("docs/guide/pages.json 的 16 页分进四组，没有「更多」组，一页不少", () => {
		const { pages } = JSON.parse(readFileSync(pagesJson, "utf8")) as { pages: DocPageView[] };
		const groups = groupDocs(pages);
		expect(groups.map((g) => g.heading)).toEqual(["开始", "节点 SDK", "CLI 参考", "参考"]);
		expect(groups.some((g) => g.id === "more")).toBe(false);
		expect(groups.flatMap((g) => g.pages.map((p) => p.slug)).sort()).toEqual(
			pages.map((p) => p.slug).sort(),
		);
		expect(groups.find((g) => g.id === "reference")?.pages.map((p) => p.slug)).toEqual([
			"feishu-notify",
			"api-client",
			"migrate-0-6",
		]);
	});
});

describe("#1412 OpenAPI 下载入口指向真实文件", () => {
	it("按钮文案「下载 OpenAPI 规范」，地址 /docs/api-client.md（控制面真实提供的文档文件）", () => {
		expect(OPENAPI_DOWNLOAD.label).toBe("下载 OpenAPI 规范");
		expect(OPENAPI_DOWNLOAD.href).toBe("/docs/api-client.md");
		expect(OPENAPI_DOWNLOAD.filename).toBe("api-client.md");
	});

	it("仓库里有这个真实文件（docs/guide/api-client.md），不是编造的地址", () => {
		expect(existsSync(join(import.meta.dirname, "../../../../docs/guide/api-client.md"))).toBe(
			true,
		);
	});
});

describe("#1412 锚点、深链与既有链接行为保留", () => {
	it("文档间链接 .md 与 .md#锚点 换成 /docs/<slug>，锚点原样带上", () => {
		expect(docHref("install-agent.md")).toBe("/docs/install-agent");
		expect(docHref("./install-agent.md")).toBe("/docs/install-agent");
		expect(docHref("/docs/api-client.md")).toBe("/docs/api-client");
		expect(docHref("install-agent.md#安装步骤")).toBe("/docs/install-agent#安装步骤");
		expect(docHref("./sdk-reference.md#ctx-log")).toBe("/docs/sdk-reference#ctx-log");
		expect(docHref("/docs/api-client.md#errors")).toBe("/docs/api-client#errors");
	});

	it("外链、前端页面地址、同页锚点不当作文档链接", () => {
		expect(docHref("https://docs.python.org/3/")).toBeUndefined();
		expect(docHref("/packages")).toBeUndefined();
		expect(docHref("#section")).toBeUndefined();
		expect(docHref("README")).toBeUndefined();
	});

	it("当前页标题：目录里有就用目录标题，没有就用 slug", () => {
		expect(docTitle(PAGES, "quickstart")).toBe("快速开始");
		expect(docTitle(PAGES, "no-such-page")).toBe("no-such-page");
	});
});

describe("Wave 3 本页目录：从文档标题提取 h2 / h3 与 GitHub 风格的锚点", () => {
	it("锚点 id：小写、去标点、空格换连字符，中文保留（和文档里已有的 .md#锚点 一致）", () => {
		expect(headingSlug("需要的 SDK 版本")).toBe("需要的-sdk-版本");
		expect(headingSlug("上传 sfly-std")).toBe("上传-sfly-std");
		expect(headingSlug("从 0.3.0 升级")).toBe("从-030-升级");
		expect(headingSlug("升级前检查 `.env`")).toBe("升级前检查-env");
		expect(headingSlug("反向代理")).toBe("反向代理");
	});

	it("提取 h1–h4（跳过围栏代码块里的 # 注释），行内代码、链接、强调还原成纯文字", () => {
		const source = [
			"# 页名",
			"",
			"## `@node` 与 `ctx.log`",
			"",
			"```sh",
			"## 这不是标题",
			"```",
			"",
			"### [链接的文字](x.md)和**强调**",
			"#### 细节",
			"## `@node` 与 `ctx.log`",
		].join("\n");
		expect(docHeadings(source)).toEqual([
			{ depth: 1, text: "页名", id: "页名" },
			{ depth: 2, text: "@node 与 ctx.log", id: "node-与-ctxlog" },
			{ depth: 3, text: "链接的文字和强调", id: "链接的文字和强调" },
			{ depth: 4, text: "细节", id: "细节" },
			{ depth: 2, text: "@node 与 ctx.log", id: "node-与-ctxlog-1" },
		]);
	});

	it("本页目录只留 h2 / h3，顺序不变", () => {
		const source = "# 页名\n\n## 第一节\n\n### 小节\n\n#### 细节\n\n## 第二节\n";
		expect(docOutline(source).map((h) => `${h.depth}:${h.text}:${h.id}`)).toEqual([
			"2:第一节:第一节",
			"3:小节:小节",
			"2:第二节:第二节",
		]);
	});

	it("文档目录的搜索按标题或 slug 筛，不区分大小写，没有匹配的组丢掉，空关键字原样返回", () => {
		const groups = groupDocs(PAGES);
		expect(filterDocGroups(groups, "  ").map((g) => g.id)).toEqual(groups.map((g) => g.id));
		expect(filterDocGroups(groups, "部署").flatMap((g) => g.pages.map((p) => p.slug))).toEqual([
			"deploy",
		]);
		expect(filterDocGroups(groups, "SDK").flatMap((g) => g.pages.map((p) => p.slug))).toEqual([
			"sdk-reference",
		]);
		expect(filterDocGroups(groups, "不存在的文档")).toEqual([]);
	});

	it("仓库里文档间链接的每个 .md#锚点 都落得到目标页的某个标题 id 上", () => {
		const dir = join(import.meta.dirname, "../../../../docs/guide");
		const { pages } = JSON.parse(readFileSync(join(dir, "pages.json"), "utf8")) as {
			pages: DocPageView[];
		};
		const missing: string[] = [];
		for (const page of pages) {
			const source = readFileSync(join(dir, `${page.slug}.md`), "utf8");
			for (const match of source.matchAll(
				/\]\((?:\.\/|\/docs\/)?([a-z0-9][a-z0-9-]*)\.md#([^)]+)\)/g,
			)) {
				const targetSlug = match[1] as string;
				const anchor = decodeURIComponent(match[2] as string);
				const target = readFileSync(join(dir, `${targetSlug}.md`), "utf8");
				const ids = new Set(docHeadings(target).map((h) => h.id));
				if (!ids.has(anchor)) missing.push(`${page.slug}.md → ${targetSlug}.md#${anchor}`);
			}
		}
		expect(missing).toEqual([]);
	});
});
