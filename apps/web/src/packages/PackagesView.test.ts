import type { PackageSummary, PackageVersionView } from "@sfly/schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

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
}));

import { PackagesView, type PackagesViewProps } from "./PackagesView";

const NOW = new Date("2026-12-23T06:00:00.000Z");
const noop = () => undefined;

function version(version: string, patch: Partial<PackageSummary["versions"][number]> = {}) {
	return {
		version,
		sha256: "9f2c111122223333444455556666777788889999aaaabbbbccccddddeeee4a1e",
		size: 2048,
		published_at: "2026-12-20T01:12:00.000Z",
		nodes: [{ name: "http_check", title: "HTTP 检查" }],
		locked_orchestrations: 0,
		...patch,
	};
}

const core: PackageSummary = {
	name: "flow-core",
	public: false,
	latest_version: "1.2.0",
	versions: [
		version("1.2.0", { locked_orchestrations: 10 }),
		version("1.1.4", { locked_orchestrations: 4, published_at: "2026-12-08T08:20:00.000Z" }),
	],
};
const std: PackageSummary = {
	name: "sfly-std",
	public: true,
	latest_version: "2.1.0",
	versions: [
		version("2.1.0", {
			locked_orchestrations: 11,
			published_at: "2026-12-02T02:00:00.000Z",
			nodes: [{ name: "a", title: "A" }],
		}),
	],
};

const versionView: PackageVersionView = {
	name: "flow-core",
	version: "1.2.0",
	sha256: "9f2c111122223333444455556666777788889999aaaabbbbccccddddeeee4a1e",
	size: 2048,
	published_at: "2026-12-20T01:12:00.000Z",
	metadata: {
		name: "flow-core",
		version: "1.2.0",
		requires_python: ">=3.11",
		nodes: [
			{
				name: "http_check",
				title: "HTTP 检查",
				entry: "flow_core.http:http_check",
				inputs: {
					type: "object",
					properties: { url: { type: "string" }, method: { type: "string" } },
					required: ["url"],
					order: ["url", "method"],
				},
				outputs: { type: "object", properties: { status: {} }, order: ["status"] },
			},
		],
	},
};

function render(props: Partial<PackagesViewProps> = {}) {
	return renderToStaticMarkup(
		createElement(PackagesView, {
			project: "demo",
			now: NOW,
			packages: [core, std],
			tab: "overview",
			onTabChange: noop,
			onSelectPackage: noop,
			onSelectVersion: noop,
			onImport: noop,
			versionView,
			refs: [],
			...props,
		}),
	);
}

describe("04-F 节点包管理：页头与包表", () => {
	it("页头：标题、副题（项目 · 已安装 · 本项目/公共项目）、唯一 accent 主按钮「导入节点包」", () => {
		const html = render();
		expect(html).toContain("节点包管理");
		expect(html).toContain("demo · 2 个已安装 · 本项目 1 · 公共项目 1");
		expect(html).toContain('data-variant="primary"');
		expect(html).toContain("导入节点包");
		// 每屏最多一个 accent 主按钮。
		expect(html.match(/data-variant="primary"/g)).toHaveLength(1);
	});

	it("包表：左栏 3 列（包名 / 来源 / 引用数），行高 48（h-12）、表头 36（h-9）；本项目在前、公共项目在后；不再有「查看」操作列", () => {
		const html = render();
		expect(html).toContain('aria-label="节点包表"');
		expect(html).toContain("包名");
		expect(html).toContain("来源");
		expect(html).toContain("引用数");
		expect(html).not.toContain("最近更新");
		expect(html).not.toContain(">查看<");
		const packageTable = html.slice(html.indexOf('data-slot="package-table"'));
		expect(
			packageTable.slice(0, packageTable.indexOf("</table>")).match(/<th /g) ?? [],
		).toHaveLength(3);
		expect(html).toContain("h-12");
		expect(html).toContain("h-9");
		const first = html.indexOf('data-package="flow-core"');
		const second = html.indexOf('data-package="sfly-std"');
		expect(first).toBeGreaterThan(-1);
		expect(second).toBeGreaterThan(first);
		expect(html).toContain("flow-core");
		expect(html).toContain("本项目");
		expect(html).toContain("公共项目");
		expect(html).toContain(">14<");
		expect(html).toContain(">11<");
	});

	it("选中行：data-state=selected，主链接 aria-current；未选中的行没有", () => {
		const html = render({ selectedName: "sfly-std" });
		expect(html).toMatch(/data-package="flow-core"[^>]*>/);
		const coreRow = html.slice(html.indexOf('data-package="flow-core"'));
		expect(coreRow.slice(0, coreRow.indexOf(">"))).not.toContain('data-state="selected"');
		const stdRow = html.slice(html.indexOf('data-package="sfly-std"'));
		expect(stdRow.slice(0, stdRow.indexOf(">"))).toContain('data-state="selected"');
		// 默认选中第一个包。
		const fallback = render({ selectedName: "gone" });
		expect(fallback.slice(fallback.indexOf('data-package="flow-core"')).slice(0, 300)).toContain(
			'data-state="selected"',
		);
		expect(fallback).toContain('aria-label="flow-core 详情"');
	});

	it("详情面板三 tab：概览 / 版本 N / 引用 N，带计数；选中 tab 由 value 决定", () => {
		const html = render();
		expect(html).toContain("概览");
		expect(html).toContain("版本");
		expect(html).toContain("引用");
		expect(html).toContain('role="tablist"');
		// 版本数 2、引用数 14。
		expect(html).toMatch(/版本.*?>2</);
		expect(html).toMatch(/引用.*?>14</);
	});

	it("宽屏主从分栏：左侧 380 列表 + 右侧详情工作区（2xl 起），窄屏上下排", () => {
		const html = render();
		expect(html).toContain(
			"grid grid-cols-1 items-start gap-4 2xl:grid-cols-[380px_minmax(0,1fr)]",
		);
		// 包表和详情面板是同一个分栏里的两个子元素。
		expect(html.indexOf('data-slot="package-table"')).toBeGreaterThan(-1);
		expect(html.indexOf('data-slot="package-detail"')).toBeGreaterThan(
			html.indexOf('data-slot="package-table"'),
		);
	});

	it("概览 tab：包名、紧凑的一行元信息条（包 ID / 来源 sha256 短码 / 发布时间与版本 / 大小）、节点类型表占据剩余宽度", () => {
		const html = render();
		expect(html).toContain('aria-label="flow-core 详情"');
		expect(html).toContain('data-slot="package-meta"');
		expect(html).toContain("包 ID");
		expect(html).toContain("本项目 · sha256:9f2c…4a1e");
		expect(html).toContain("2.0 KB");
		// 元信息条是横向 flex 换行，不再是 72px 标签列的 4 行竖排 dl。
		const meta = html.slice(html.indexOf('data-slot="package-meta"'));
		expect(meta.slice(0, meta.indexOf(">"))).toContain("flex flex-wrap");
		expect(meta.slice(0, 600)).not.toContain("grid-cols-[72px");
		// 完整 sha256 在 dd 的 title 里。
		expect(meta).toMatch(/<dd[^>]*title="9f2c1111[0-9a-f]*4a1e"/);
		// 节点类型表占满剩余宽度：第一列 grow，描述不再限死 w-72。
		expect(html).toContain(">节点类型</th>");
		expect(html).not.toContain("w-72");
		expect(html).toContain('aria-label="节点类型"');
		expect(html).toContain("http_check");
		expect(html).toContain("HTTP 检查");
		expect(html).toContain("名字后面带 * 的：输入必填，输出一定会有。");
	});

	it("版本 tab：版本行标出当前与最新、锁定说明、设为当前按钮；当前行 data-state=selected", () => {
		const html = render({ tab: "versions", selectedVersion: "1.1.4" });
		expect(html).toContain('aria-label="版本"');
		expect(html).toContain("当前");
		expect(html).toContain("最新");
		expect(html).toContain("4 个场景锁定了这个版本");
		expect(html).toContain("10 个场景锁定了这个版本");
		expect(html).toContain("设为当前");
		expect(html).toContain("9f2c…4a1e");
		expect(html).toContain('data-state="selected"');
		expect(html).toContain('aria-current="true"');
	});

	it("引用 tab：列出引用这个包的场景与场景版本，不引用的不列；为空时写空态文案", () => {
		const html = render({
			tab: "refs",
			refs: [
				{ orchestrationId: "o1", name: "混合压测", version: "v12" },
				{ orchestrationId: "o2", name: "冒烟回归", version: "v12" },
			],
		});
		expect(html).toContain('aria-label="场景引用"');
		expect(html).toContain("混合压测");
		expect(html).toContain("冒烟回归");
		expect(html).toContain("v12");
		expect(html).toContain("/p/demo/orchestrations/o1");
		// 14 个锁定里有 2 个来自最新版本，其余写「另有」。
		expect(html).toContain("另有 12 个场景锁定了旧版本");
		const empty = render({ tab: "refs", refs: [] });
		expect(empty).toContain("还没有场景引用这个节点包");
		expect(empty).not.toContain("暂无数据");
	});

	it("空态：还没有发布节点包 + 发布命令 + 文档链接，不写「暂无数据」", () => {
		const html = render({ packages: [] });
		expect(html).toContain("还没有发布节点包");
		expect(html).toContain("uv run sfly publish");
		expect(html).toContain("快速开始");
		expect(html).toContain("发布");
		expect(html).not.toContain("暂无数据");
		expect(html).not.toContain("节点包表");
	});

	it("加载失败：错误面板「无法加载节点包」与重试；加载中不出错误", () => {
		const failed = render({ packages: undefined, error: new Error("boom"), onRetry: noop });
		expect(failed).toContain("无法加载节点包");
		expect(failed).toContain("重试");
		const loading = render({ packages: undefined });
		expect(loading).not.toContain("无法加载节点包");
	});

	it("不可信文字转义：包名与场景名里的标签不会成为 HTML", () => {
		const evil: PackageSummary = {
			...core,
			name: "<img src=x onerror=alert(1)>",
			versions: [version("1.2.0")],
			latest_version: "1.2.0",
		};
		const html = render({
			packages: [evil],
			tab: "refs",
			refs: [{ orchestrationId: "o1", name: "<script>alert(1)</script>", version: "v1" }],
		});
		expect(html).not.toContain("<img src=x");
		expect(html).not.toContain("<script>alert(1)");
		expect(html).toContain("&lt;img");
	});
});
