import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DocPageView } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	DOCS_ARTICLE_WIDTH,
	DOCS_GAP_PX,
	DOCS_LAYOUT_CLASS,
	DOCS_SUBTITLE,
	DOCS_TOC_WIDTH,
	docHref,
	docsCrumb,
	docTitle,
	groupDocs,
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

describe("#1412 04-L 布局规格：左侧目录 240 + 正文列 836 + 间距 16", () => {
	it("目录 240、正文列 836、间距 16，网格类用这三个值", () => {
		expect(DOCS_TOC_WIDTH).toBe(240);
		expect(DOCS_ARTICLE_WIDTH).toBe(836);
		expect(DOCS_GAP_PX).toBe(16);
		expect(DOCS_LAYOUT_CLASS).toContain("xl:grid-cols-[240px_minmax(0,836px)]");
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
