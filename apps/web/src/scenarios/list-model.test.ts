import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { untrustedPartsPlain } from "#/lib/untrusted-text";
import {
	emptySubtitleParts,
	favoritesStorageKey,
	filterScenarios,
	isNameTruncated,
	parseFavorites,
	SCENARIO_EMPTY_EXPLANATION,
	SCENARIO_EMPTY_PREP_LABEL,
	SCENARIO_EMPTY_TITLE,
	SCENARIO_NAME_MAX_LINES,
	type ScenarioPrepInput,
	scenarioFilterChips,
	scenarioPrepItems,
	scenarioSubtitleParts,
	scenarioTemplateLinkLabel,
	sortScenarios,
	toggleFavorite,
	versionState,
	versionTagText,
} from "./list-model";
import { ScenarioEmptyCard } from "./ScenarioEmpty";
import { ScenarioFilterChips } from "./ScenarioFilters";

/** 04-A / 04-B 场景列表（#1405）：筛选 chip、版本 tag、排序、名称截断、空态准备项与模板链。 */

interface Row {
	id: string;
	name: string;
	head_version: number;
	updated_at: string;
	last_run: { started_at: string } | null;
}

const row = (n: number, head: number, updated: string, ran: string | null): Row => ({
	id: `s${n}`,
	name: `场景 ${n}`,
	head_version: head,
	updated_at: updated,
	last_run: ran ? { started_at: ran } : null,
});

/** 9 个场景：3 个草稿（从未保存过版本）、6 个已发布；收藏 5 个。 */
const ALL = [
	row(1, 12, "2026-12-23T06:02:00Z", "2026-12-23T05:00:00Z"),
	row(2, 12, "2026-12-23T05:48:00Z", "2026-12-22T08:00:00Z"),
	row(3, 9, "2026-12-19T09:05:00Z", "2026-12-19T08:00:00Z"),
	row(4, 3, "2026-12-19T10:20:00Z", null),
	row(5, 7, "2026-12-19T08:31:00Z", "2026-12-18T02:00:00Z"),
	row(6, 0, "2026-12-18T07:20:00Z", "2026-12-17T03:00:00Z"),
	row(7, 0, "2026-12-17T03:40:00Z", "2026-12-16T04:00:00Z"),
	row(8, 4, "2026-12-16T01:12:00Z", "2026-12-15T05:00:00Z"),
	row(9, 0, "2026-12-15T06:26:00Z", null),
];
const FAVORITES = new Set(["s1", "s2", "s3", "s4", "s5"]);

describe("04-A 筛选 chip：开/关两态与计数", () => {
	it("四个 chip 依次是 全部 / 草稿 / 已发布 / 收藏，计数 9 / 3 / 6 / 5；只按下当前那个", () => {
		expect(scenarioFilterChips(ALL, "all", FAVORITES)).toEqual([
			{ id: "all", label: "全部", count: 9, pressed: true },
			{ id: "draft", label: "草稿", count: 3, pressed: false },
			{ id: "published", label: "已发布", count: 6, pressed: false },
			{ id: "favorite", label: "收藏", count: 5, pressed: false },
		]);
		expect(scenarioFilterChips(ALL, "favorite", FAVORITES).map((c) => [c.id, c.pressed])).toEqual([
			["all", false],
			["draft", false],
			["published", false],
			["favorite", true],
		]);
	});

	it("计数随结果更新：搜索、筛选之后只剩 2 个时按这 2 个算", () => {
		const results = ALL.slice(0, 2);
		expect(scenarioFilterChips(results, "draft", FAVORITES)).toEqual([
			{ id: "all", label: "全部", count: 2, pressed: false },
			{ id: "draft", label: "草稿", count: 0, pressed: true },
			{ id: "published", label: "已发布", count: 2, pressed: false },
			{ id: "favorite", label: "收藏", count: 2, pressed: false },
		]);
	});

	it("筛选：草稿 = 从未保存过版本，已发布 = 保存过版本，收藏 = 在收藏里", () => {
		expect(filterScenarios(ALL, "all", FAVORITES).map((s) => s.id)).toEqual(ALL.map((s) => s.id));
		expect(filterScenarios(ALL, "draft", FAVORITES).map((s) => s.id)).toEqual(["s6", "s7", "s9"]);
		expect(filterScenarios(ALL, "published", FAVORITES)).toHaveLength(6);
		expect(filterScenarios(ALL, "favorite", FAVORITES).map((s) => s.id)).toEqual([
			"s1",
			"s2",
			"s3",
			"s4",
			"s5",
		]);
	});

	it("版本 tag：草稿（未保存）与已发布（vN）", () => {
		const published = row(1, 12, "2026-12-23T06:02:00Z", null);
		const draft = row(6, 0, "2026-12-18T07:20:00Z", null);
		expect(versionState(published)).toBe("published");
		expect(versionState(draft)).toBe("draft");
		expect(versionTagText(published)).toBe("v12");
		expect(versionTagText(draft)).toBe("未保存");
	});

	it("渲染两态：按下的是 selection + primary 边 + primary 文字，没按下的是 secondary + border + ink-subtle，计数关着是 muted-foreground", () => {
		const html = renderToStaticMarkup(
			createElement(ScenarioFilterChips, {
				chips: scenarioFilterChips(ALL, "published", FAVORITES),
				onSelect: () => {},
			}),
		);
		const buttons = html.split("<button").slice(1);
		expect(buttons).toHaveLength(4);
		const [all, draft, published, favorite] = buttons as [string, string, string, string];
		// 按下（已发布）
		expect(published).toContain('aria-pressed="true"');
		expect(published).toContain("border-primary");
		expect(published).toContain("bg-selection");
		expect(published).toContain("text-(--primary)");
		expect(published).toContain("font-medium");
		expect(published).not.toContain("bg-secondary");
		// 没按下（全部 / 草稿 / 收藏）
		for (const off of [all, draft, favorite]) {
			expect(off).toContain('aria-pressed="false"');
			expect(off).toContain("bg-secondary");
			expect(off).toContain("border-border");
			expect(off).toContain("text-ink-subtle");
			expect(off).not.toContain("border-primary");
			expect(off).not.toContain("bg-selection");
		}
		// 计数：mono 小字；没按下时 muted-foreground，按下时 primary
		expect(all).toMatch(/text-muted-foreground[^>]*>9</);
		expect(draft).toMatch(/text-muted-foreground[^>]*>3</);
		expect(published).toMatch(/text-\(--primary\)[^>]*>6</);
		expect(favorite).toMatch(/text-muted-foreground[^>]*>5</);
		expect(html).toContain(">全部<");
		expect(html).toContain(">草稿<");
		expect(html).toContain(">已发布<");
		expect(html).toContain(">收藏<");
	});
});

describe("04-A 排序", () => {
	it("最近更新：updated_at 降序", () => {
		expect(sortScenarios(ALL, "updated").map((s) => s.id)).toEqual([
			"s1",
			"s2",
			"s4",
			"s3",
			"s5",
			"s6",
			"s7",
			"s8",
			"s9",
		]);
	});

	it("最近运行：最近一次运行的开始时间降序，没运行过的排最后", () => {
		expect(sortScenarios(ALL, "last_run").map((s) => s.id)).toEqual([
			"s1",
			"s2",
			"s3",
			"s5",
			"s6",
			"s7",
			"s8",
			"s4",
			"s9",
		]);
	});

	it("名称：按中文排序；不改动入参", () => {
		const before = ALL.map((s) => s.id);
		const sorted = sortScenarios(
			[
				{ ...row(1, 1, "2026-01-01T00:00:00Z", null), name: "撮合压测" },
				{ ...row(2, 1, "2026-01-01T00:00:00Z", null), name: "日终对账" },
				{ ...row(3, 1, "2026-01-01T00:00:00Z", null), name: "巡检" },
			],
			"name",
		);
		expect(sorted.map((s) => s.name)).toEqual(["撮合压测", "日终对账", "巡检"]);
		expect(ALL.map((s) => s.id)).toEqual(before);
	});
});

describe("04-A 副标题与收藏", () => {
	it("副标题：「项目名 · 9 个场景 · 3 个草稿 · 5 个收藏」，项目名单独成段", () => {
		const parts = scenarioSubtitleParts("交易系统测试", ALL, FAVORITES);
		expect(untrustedPartsPlain(parts)).toBe("交易系统测试 · 9 个场景 · 3 个草稿 · 5 个收藏");
		// 项目名是不可信文字那一段，不是固定文案
		expect(parts[0]).toEqual({ untrusted: "交易系统测试" });
		expect(untrustedPartsPlain(emptySubtitleParts("交易系统测试"))).toBe(
			"交易系统测试 · 还没有场景",
		);
	});

	it("收藏只记在这个浏览器里、按项目分开；坏数据当作空；切换是增/删", () => {
		expect(favoritesStorageKey("default")).toBe("sfly.scenario-favorites.default");
		expect(parseFavorites(null)).toEqual([]);
		expect(parseFavorites("not json")).toEqual([]);
		expect(parseFavorites('{"a":1}')).toEqual([]);
		expect(parseFavorites('["s1",2,null,"s2"]')).toEqual(["s1", "s2"]);
		expect(toggleFavorite(["s1"], "s2")).toEqual(["s1", "s2"]);
		expect(toggleFavorite(["s1", "s2"], "s1")).toEqual(["s2"]);
	});
});

describe("04-A 长名称截断规则：最多 2 行，真的被截断才给 tooltip", () => {
	it("常量是 2 行", () => {
		expect(SCENARIO_NAME_MAX_LINES).toBe(2);
	});

	it("内容高度超出可见高度才算截断（留 1px 亚像素容差）", () => {
		expect(isNameTruncated(48, 48)).toBe(false);
		expect(isNameTruncated(48.5, 48)).toBe(false);
		expect(isNameTruncated(49, 48)).toBe(false);
		expect(isNameTruncated(49.5, 48)).toBe(true);
		expect(isNameTruncated(72, 48)).toBe(true);
		// 还没排版（高度为 0）不算截断
		expect(isNameTruncated(48, 0)).toBe(false);
	});
});

describe("04-B 空态：准备项与模板链", () => {
	const ready: ScenarioPrepInput = {
		agents: [
			{ name: "linx-sh-01", status: "online", running_tasks: [1, 2, 3], info: { slots: 8 } },
			{ name: "linx-sh-02", status: "offline", running_tasks: [], info: { slots: 4 } },
		],
		packages: [
			{ name: "flow-core", latest_version: "1.2.0", versions: ["1.2.0", "1.1.0"] },
			{ name: "http-kit", latest_version: "0.9.0", versions: ["0.9.0"] },
			{ name: "mq-kit", latest_version: "0.3.0", versions: ["0.3.0"] },
			{ name: "db-kit", latest_version: "0.1.0", versions: ["0.1.0"] },
		],
	};

	it("三条都就绪：Agent 在线 / 节点包已就绪 / 版本库可用，取真实数据", () => {
		const items = scenarioPrepItems(ready);
		expect(items.map((i) => [i.id, i.title, i.ready, i.fix])).toEqual([
			["agent", "Agent 在线", true, null],
			["packages", "节点包已就绪", true, null],
			["versions", "版本库可用", true, null],
		]);
		expect(untrustedPartsPlain(items[0]?.meta ?? [])).toBe("linx-sh-01 · 槽位 3/8");
		expect(untrustedPartsPlain(items[1]?.meta ?? [])).toBe("flow-core v1.2.0 等 4 个");
		expect(untrustedPartsPlain(items[2]?.meta ?? [])).toBe("已发布 5 个版本，可随时回滚");
	});

	it("只有一个节点包时不写「等 N 个」", () => {
		const items = scenarioPrepItems({
			agents: ready.agents,
			packages: [ready.packages[0] as ScenarioPrepInput["packages"][number]],
		});
		expect(untrustedPartsPlain(items[1]?.meta ?? [])).toBe("flow-core v1.2.0");
	});

	it("未就绪：没有在线 Agent、没有节点包时给修复链接，meta 为空", () => {
		const items = scenarioPrepItems({
			agents: [{ name: "linx-sh-02", status: "offline", running_tasks: [], info: { slots: 4 } }],
			packages: [],
		});
		expect(items.map((i) => [i.id, i.ready, i.meta, i.fix])).toEqual([
			["agent", false, null, { label: "查看 Agent", target: "agents" }],
			["packages", false, null, { label: "查看节点包", target: "packages" }],
			["versions", false, null, { label: "查看节点包", target: "packages" }],
		]);
	});

	it("模板链：没有模板接口时文案不带数字；有数量时写 N 个场景模板", () => {
		expect(scenarioTemplateLinkLabel(null)).toBe("或从模板开始：查看场景模板");
		expect(scenarioTemplateLinkLabel(null)).not.toMatch(/\d/);
		expect(scenarioTemplateLinkLabel(12)).toBe("或从模板开始：查看 12 个场景模板");
	});

	it("渲染空态卡：标题、解释、准备项三行、模板链、脚注；没有「暂无数据」，卡内没有主按钮（C-14）", () => {
		const html = renderToStaticMarkup(
			createElement(ScenarioEmptyCard, {
				prep: scenarioPrepItems(ready),
				templateLabel: scenarioTemplateLinkLabel(null),
				links: {
					fix: (target, label) => createElement("a", { href: `/p/default/${target}` }, label),
					templates: (label) => createElement("a", { href: "/docs/quickstart" }, label),
					docs: createElement("a", { href: "/docs" }, "开发文档"),
					quickstart: createElement("a", { href: "/docs/quickstart" }, "快速开始"),
				},
			}),
		);
		expect(html).toContain(SCENARIO_EMPTY_TITLE);
		expect(html).toContain(SCENARIO_EMPTY_EXPLANATION);
		expect(html).toContain(SCENARIO_EMPTY_PREP_LABEL);
		expect(html).toContain("Agent 在线");
		expect(html).toContain("linx-sh-01 · 槽位 3/8");
		expect(html).toContain("节点包已就绪");
		expect(html).toContain("flow-core v1.2.0 等 4 个");
		expect(html).toContain("版本库可用");
		expect(html).toContain("已发布 5 个版本，可随时回滚");
		expect(html).toContain("或从模板开始：查看场景模板");
		expect(html).toContain("按 ⌘K 也可以随时新建场景");
		expect(html).toContain("开发文档");
		expect(html).toContain("快速开始");
		// 「暂无数据」不出现
		expect(html).not.toContain("暂无数据");
		// C-14：空态卡内不放 accent 主按钮（整张卡没有按钮）
		expect(html).not.toContain("<button");
		// 准备项三行各带 data-prep-item
		for (const id of ["agent", "packages", "versions"]) {
			expect(html).toContain(`data-prep-item="${id}"`);
		}
	});

	it("渲染未就绪的空态：修复链接出现在对应行，没有 meta", () => {
		const html = renderToStaticMarkup(
			createElement(ScenarioEmptyCard, {
				prep: scenarioPrepItems({ agents: [], packages: [] }),
				templateLabel: scenarioTemplateLinkLabel(null),
				links: {
					fix: (target, label) => createElement("a", { href: `/p/default/${target}` }, label),
					templates: (label) => createElement("a", { href: "/docs/quickstart" }, label),
					docs: createElement("a", { href: "/docs" }, "开发文档"),
					quickstart: createElement("a", { href: "/docs/quickstart" }, "快速开始"),
				},
			}),
		);
		expect(html).toContain('href="/p/default/agents"');
		expect(html).toContain('href="/p/default/packages"');
		expect(html).toContain("查看 Agent");
		expect(html).toContain("查看节点包");
		expect(html).not.toContain("槽位");
		expect(html).not.toContain("暂无数据");
	});
});
