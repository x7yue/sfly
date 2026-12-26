import type { DiffableDocument, DocumentDiff } from "@sfly/orchestration";
import { diffDocuments, isEmptyDiff } from "@sfly/orchestration";
import type { VersionSummaryView } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { untrustedPartsPlain } from "#/lib/untrusted-text";
import {
	adjacentVersion,
	canPublish,
	columnLabels,
	diffFilters,
	diffMeta,
	diffStats,
	diffTitle,
	emptyDiffMessage,
	fieldDiffRows,
	filterFieldDiffRows,
	PUBLISH_NOTICE,
	pickVersion,
	previousVersion,
	publishLabel,
	ROLLBACK_COPY,
	resolveSelection,
	rollbackDialogDescription,
	rollbackDialogTitle,
	rollbackHint,
	rollbackLabel,
	rollbackTarget,
	singlePaneMessage,
	TIMELINE_VISIBLE,
	timelineWindow,
	VERSIONS_ENTRY_IDS,
	VERSIONS_ENTRY_MAP,
	versionMeta,
	versionStateLabel,
	versionStateOf,
	versionSummary,
	versionsHeaderSubtitle,
} from "./versions-model";

const NOW = new Date("2026-12-23T00:00:00");

const version = (number: number, author = "林知远", at = "2026-12-20T14:02:00") =>
	({ number, author, author_via: null, created_at: at }) satisfies VersionSummaryView;

const list = (numbers: number[]) => numbers.map((n) => version(n));

const EMPTY: DocumentDiff = {
	settings: [],
	nodes: { added: [], removed: [], changed: [] },
	edges: { added: [], removed: [] },
	moved: [],
	annotations: { added: [], removed: [], changed: [] },
};

const SAMPLE: DocumentDiff = {
	settings: [{ path: "default_agent", kind: "agent", before: "a", after: "b" }],
	nodes: {
		added: [{ id: "n3", kind: "package" }],
		removed: [{ id: "n0", kind: "package" }],
		changed: [
			{
				id: "n1",
				kind: "package",
				display_name: "拉取",
				changes: [{ path: "inputs.url", kind: "input", key: "url", before: "old", after: "new" }],
			},
		],
	},
	edges: {
		added: [{ from: "n1", to: "n3", kind: "chain" }],
		removed: [{ from: "n0", to: "n1", kind: "dispatch" }],
	},
	moved: ["n2"],
	annotations: {
		added: [{ id: "a2", title: "新" }],
		removed: [{ id: "a0", title: "旧" }],
		changed: [
			{
				id: "a1",
				title: "改",
				changes: [{ path: "title", kind: "name", before: "x", after: "y" }],
			},
		],
	},
};

describe("草稿 / 已发布：最新保存的版本是草稿，更早的都已发布", () => {
	it("最新版本是 draft，其余是 published；标签是「草稿」「已发布」", () => {
		const versions = list([3, 2, 1]);
		expect(versionStateOf(versions, 3)).toBe("draft");
		expect(versionStateOf(versions, 2)).toBe("published");
		expect(versionStateOf(versions, 1)).toBe("published");
		expect(versionStateLabel("draft")).toBe("草稿");
		expect(versionStateLabel("published")).toBe("已发布");
	});
});

describe("选中与时间线", () => {
	it("previousVersion 取更早的版本；最早的和不认识的版本没有", () => {
		const versions = list([3, 2, 1]);
		expect(previousVersion(versions, 3)).toBe(2);
		expect(previousVersion(versions, 2)).toBe(1);
		expect(previousVersion(versions, 1)).toBeUndefined();
		expect(previousVersion(versions, 9)).toBeUndefined();
	});

	it("默认选中当前草稿，对比上一个版本 → 当前草稿", () => {
		expect(resolveSelection(list([3, 2, 1]), undefined, undefined)).toEqual({
			a: 2,
			b: 3,
			comparing: true,
		});
	});

	it("URL 给 b：a 缺省是 b 的上一个版本；b 是最早的版本时没有可对比的", () => {
		const versions = list([3, 2, 1]);
		expect(resolveSelection(versions, undefined, 2)).toEqual({ a: 1, b: 2, comparing: true });
		expect(resolveSelection(versions, undefined, 1)).toEqual({
			a: undefined,
			b: 1,
			comparing: false,
		});
	});

	it("URL 给 a：b 缺省是最新版本；a 与 b 相同不算对比", () => {
		const versions = list([3, 2, 1]);
		expect(resolveSelection(versions, 1, undefined)).toEqual({ a: 1, b: 3, comparing: true });
		expect(resolveSelection(versions, 1, 3)).toEqual({ a: 1, b: 3, comparing: true });
		expect(resolveSelection(versions, 1, 1)).toEqual({ a: 1, b: 1, comparing: false });
	});

	it("只有一个版本或还没有版本", () => {
		expect(resolveSelection(list([1]), undefined, undefined)).toEqual({
			a: undefined,
			b: 1,
			comparing: false,
		});
		expect(resolveSelection([], undefined, undefined)).toEqual({
			a: undefined,
			b: undefined,
			comparing: false,
		});
	});

	it("点版本卡：与它的上一个版本对比；最早的版本只有自己", () => {
		const versions = list([3, 2, 1]);
		expect(pickVersion(versions, 3)).toEqual({ a: 2, b: 3 });
		expect(pickVersion(versions, 2)).toEqual({ a: 1, b: 2 });
		expect(pickVersion(versions, 1)).toEqual({ a: undefined, b: 1 });
	});

	it("时间线默认显示最近 5 个，更早的计数；选中的在更早的位置时把它显示出来；展开后全部显示", () => {
		const versions = list(Array.from({ length: 12 }, (_, i) => 12 - i));
		expect(TIMELINE_VISIBLE).toBe(5);
		expect(timelineWindow(versions, 12, false)).toEqual({
			visible: versions.slice(0, 5),
			hidden: 7,
		});
		expect(timelineWindow(versions, 5, false)).toEqual({
			visible: versions.slice(0, 8),
			hidden: 4,
		});
		expect(timelineWindow(versions, 12, true)).toEqual({ visible: versions, hidden: 0 });
		expect(timelineWindow(list([2, 1]), 1, false)).toEqual({
			visible: list([2, 1]),
			hidden: 0,
		});
	});

	it("↑ / ↓ 在可见的版本卡之间移动到相邻版本，到头了不动", () => {
		const visible = list([12, 11, 10, 9, 8]);
		expect(adjacentVersion(visible, 10, -1)).toBe(11);
		expect(adjacentVersion(visible, 10, 1)).toBe(9);
		expect(adjacentVersion(visible, 12, -1)).toBeUndefined();
		expect(adjacentVersion(visible, 8, 1)).toBeUndefined();
		expect(adjacentVersion(visible, undefined, 1)).toBe(12);
	});
});

describe("页头与标题文案", () => {
	it("副题：「场景名 · 当前 v12 草稿 · 已发布 v11 · 共 12 个版本」；场景名单独成段（不可信）", () => {
		const parts = versionsHeaderSubtitle("混合压测", list([12, 11]));
		expect(untrustedPartsPlain(parts)).toBe("混合压测 · 当前 v12 草稿 · 已发布 v11 · 共 2 个版本");
		expect(parts[0]).toEqual({ untrusted: "混合压测" });
		expect(untrustedPartsPlain(versionsHeaderSubtitle("混合压测", list([1])))).toBe(
			"混合压测 · 当前 v1 草稿 · 还没有已发布版本 · 共 1 个版本",
		);
	});

	it("发布按钮写「发布 vN」", () => {
		expect(publishLabel(12)).toBe("发布 v12");
	});

	it("diff 标题：「v11 已发布 → v12 草稿」；只有一个版本时写「v1 草稿」", () => {
		const versions = list([3, 2, 1]);
		expect(diffTitle(versions, resolveSelection(versions, undefined, undefined))).toBe(
			"v2 已发布 → v3 草稿",
		);
		expect(diffTitle(versions, resolveSelection(versions, undefined, 2))).toBe(
			"v1 已发布 → v2 已发布",
		);
		expect(diffTitle(versions, resolveSelection(versions, undefined, 1))).toBe("v1 已发布");
		const single = list([1]);
		expect(diffTitle(single, resolveSelection(single, undefined, undefined))).toBe("v1 草稿");
	});
});

describe("字段级 diff 行与统计", () => {
	it("按 场景设置 → 节点（新增、删除、改动字段）→ 连线 → 注释框 → 布局 逐行列出，键不重复", () => {
		const rows = fieldDiffRows(SAMPLE);
		expect(rows.map((r) => r.kind)).toEqual([
			"field",
			"node",
			"node",
			"field",
			"edge",
			"edge",
			"annotation",
			"annotation",
			"field",
			"moved",
		]);
		expect(rows[0]).toMatchObject({ scope: "settings", change: { path: "default_agent" } });
		expect(rows[1]).toMatchObject({ change: "added", node: { id: "n3" } });
		expect(rows[2]).toMatchObject({ change: "removed", node: { id: "n0" } });
		expect(rows[3]).toMatchObject({
			scope: "node",
			owner: { kind: "node", node: { id: "n1" } },
			change: { path: "inputs.url" },
		});
		expect(rows[4]).toMatchObject({ change: "added", edge: { from: "n1", to: "n3" } });
		expect(rows[5]).toMatchObject({ change: "removed", edge: { kind: "dispatch" } });
		expect(rows[6]).toMatchObject({ change: "added", annotation: { id: "a2" } });
		expect(rows[7]).toMatchObject({ change: "removed", annotation: { id: "a0" } });
		expect(rows[8]).toMatchObject({
			scope: "annotation",
			owner: { kind: "annotation", annotation: { id: "a1" } },
			change: { path: "title" },
		});
		expect(rows[9]).toMatchObject({ ids: ["n2"] });
		expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
	});

	it("没有差异时没有行", () => {
		expect(fieldDiffRows(EMPTY)).toEqual([]);
	});

	it("统计：变更行数；节点数是改动节点字段、新增 / 删除的节点、移动过的节点去重", () => {
		expect(diffStats(SAMPLE)).toEqual({ changes: 10, nodes: 4 });
		expect(diffStats(EMPTY)).toEqual({ changes: 0, nodes: 0 });
	});

	it("同一节点的两处字段改动算 2 处变更、1 个节点", () => {
		const diff: DocumentDiff = {
			...EMPTY,
			nodes: {
				added: [],
				removed: [],
				changed: [
					{
						id: "n1",
						kind: "package",
						changes: [
							{ path: "timeout", kind: "seconds", before: 1200, after: 1800 },
							{ path: "retries", kind: "other", before: 2, after: 3 },
						],
					},
				],
			},
		};
		expect(diffStats(diff)).toEqual({ changes: 2, nodes: 1 });
	});

	it("真实的 diffDocuments：节点输入改动、节点增删、连线增删各成一行", () => {
		type TestNode = { id: string; kind: string } & Record<string, unknown>;
		const doc = (nodes: readonly TestNode[], edges: DiffableDocument["edges"]) => ({
			default_agent: "a",
			nodes,
			edges,
		});
		const before = doc(
			[
				{
					id: "fetch",
					kind: "package",
					package: "p",
					node: "x",
					inputs: { url: "https://example.test/v1" },
				},
				{ id: "gone", kind: "package", package: "p", node: "y", inputs: {} },
			],
			[{ from: "fetch", to: "gone", kind: "chain" }],
		);
		const after = doc(
			[
				{
					id: "fetch",
					kind: "package",
					package: "p",
					node: "x",
					inputs: { url: "https://example.test/v2" },
				},
				{ id: "added", kind: "package", package: "p", node: "z", inputs: {} },
			],
			[{ from: "fetch", to: "added", kind: "chain" }],
		);
		const diff = diffDocuments(before, after);
		expect(isEmptyDiff(diff)).toBe(false);
		const rows = fieldDiffRows(diff);
		expect(
			rows.some((r) => r.kind === "node" && r.change === "removed" && r.node.id === "gone"),
		).toBe(true);
		expect(
			rows.some((r) => r.kind === "node" && r.change === "added" && r.node.id === "added"),
		).toBe(true);
		expect(
			rows.some(
				(r) =>
					r.kind === "field" &&
					r.owner?.kind === "node" &&
					r.owner.node.id === "fetch" &&
					r.change.kind === "input" &&
					r.change.before === "https://example.test/v1" &&
					r.change.after === "https://example.test/v2",
			),
		).toBe(true);
		expect(rows.some((r) => r.kind === "edge" && r.change === "added")).toBe(true);
		expect(rows.some((r) => r.kind === "edge" && r.change === "removed")).toBe(true);
	});
});

describe("diff meta 与空态文案", () => {
	it("「5 处变更 · 3 个节点 · 由 林知远 保存于 12-20 14:02」；作者单独成段（不可信）", () => {
		const diff: DocumentDiff = {
			...EMPTY,
			nodes: {
				added: [],
				removed: [],
				changed: [
					{
						id: "a",
						kind: "package",
						changes: [
							{ path: "timeout", kind: "seconds", before: 1200, after: 1800 },
							{ path: "retries", kind: "other", before: 2, after: 3 },
						],
					},
					{
						id: "b",
						kind: "package",
						changes: [{ path: "timeout", kind: "seconds", before: 1, after: 2 }],
					},
				],
			},
		};
		const parts = diffMeta(diff, version(12), NOW);
		expect(untrustedPartsPlain(parts)).toBe("3 处变更 · 2 个节点 · 由 林知远 保存于 12-20 14:02");
		expect(parts[1]).toEqual({ untrusted: "林知远" });
		expect(untrustedPartsPlain(diffMeta(EMPTY, version(12), NOW))).toBe(
			"没有变更 · 由 林知远 保存于 12-20 14:02",
		);
	});

	it("空 diff：最新草稿写「与已发布版本一致」，已发布版本写「与 vN 内容相同」，没有左侧版本时写最早的版本", () => {
		expect(emptyDiffMessage(true, 11, 11)).toBe("与已发布版本一致");
		expect(emptyDiffMessage(true, 1, 2)).toBe("与 v1 内容相同");
		expect(emptyDiffMessage(false, 10, 9)).toBe("与 v10 内容相同");
		expect(emptyDiffMessage(true, undefined, undefined)).toBe(
			"这是最早的版本，没有更早的版本可以对比。",
		);
	});

	it("只有一个版本可看：同一个版本与最早的版本分开写", () => {
		expect(singlePaneMessage({ a: 1, b: 1, comparing: false })).toBe(
			"同一个版本，没有可对比的差异。",
		);
		expect(singlePaneMessage({ a: undefined, b: 1, comparing: false })).toBe(
			"这是最早的版本，没有更早的版本可以对比。",
		);
	});
});

describe("列头与单版本 meta", () => {
	it("列头写「vN 已发布 / 草稿」；只有一个版本可看时没有列头", () => {
		const versions = list([12, 11, 10]);
		expect(columnLabels(versions, resolveSelection(versions, undefined, undefined))).toEqual({
			left: "v11 已发布",
			right: "v12 草稿",
		});
		expect(columnLabels(versions, resolveSelection(versions, 10, 11))).toEqual({
			left: "v10 已发布",
			right: "v11 已发布",
		});
		expect(columnLabels(versions, resolveSelection(versions, 1, 1))).toBeUndefined();
		expect(columnLabels(versions, resolveSelection(versions, undefined, 10))).toBeUndefined();
	});

	it("单版本 meta：作者单独成段，时间用控制面的时间格式", () => {
		const parts = versionMeta(version(12), NOW);
		expect(untrustedPartsPlain(parts)).toBe("由 林知远 保存于 12-20 14:02");
		expect(parts[1]).toEqual({ untrusted: "林知远" });
	});
});

describe("版本卡摘要", () => {
	it("最新草稿写「N 处变更待发布」，无变更写「与已发布版本一致」", () => {
		expect(versionSummary(true, 11, SAMPLE)).toBe("10 处变更待发布");
		expect(versionSummary(true, 11, EMPTY)).toBe("与已发布版本一致");
	});

	it("已发布版本写「N 处变更 · 相对 vN」，无变更写「与 vN 内容相同」", () => {
		expect(versionSummary(false, 10, SAMPLE)).toBe("10 处变更 · 相对 v10");
		expect(versionSummary(false, 10, EMPTY)).toBe("与 v10 内容相同");
	});

	it("最早的版本写「首个版本」；差异还没取到时不写", () => {
		expect(versionSummary(false, undefined, null)).toBe("首个版本");
		expect(versionSummary(true, 11, null)).toBeUndefined();
	});
});

describe("发布", () => {
	it("草稿与已发布版本有差异才能点；差异没取到先禁用；只有一个版本时可以点", () => {
		expect(canPublish([], null)).toBe(false);
		expect(canPublish(list([1]), null)).toBe(true);
		expect(canPublish(list([2, 1]), null)).toBe(false);
		expect(canPublish(list([2, 1]), EMPTY)).toBe(false);
		expect(canPublish(list([2, 1]), SAMPLE)).toBe(true);
	});

	it("发布说明：说明控制面没有单独的发布动作、保存即生效", () => {
		expect(PUBLISH_NOTICE.description).toContain("没有单独的发布动作");
		expect(PUBLISH_NOTICE.description).toContain("保存");
		expect(PUBLISH_NOTICE.detail(12)).toContain("v12");
		expect(PUBLISH_NOTICE.disabled).toContain("没有待发布的变更");
		expect(PUBLISH_NOTICE.close).toBe("关闭");
	});
});

describe("回滚", () => {
	it("只有对比左侧比右侧更早（a < b）时才有回滚目标", () => {
		expect(rollbackTarget({ a: 11, b: 12, comparing: true })).toBe(11);
		expect(rollbackTarget({ a: 12, b: 11, comparing: true })).toBeUndefined();
		expect(rollbackTarget({ a: 11, b: 11, comparing: false })).toBeUndefined();
		expect(rollbackTarget({ a: undefined, b: 1, comparing: false })).toBeUndefined();
	});

	it("文案：按钮「回滚到 v11」、提示「回滚会以 v11 为基准新建 v13 草稿，不覆盖 v12。」", () => {
		expect(rollbackLabel(11)).toBe("回滚到 v11");
		expect(rollbackHint(11, 13, 12)).toBe("回滚会以 v11 为基准新建 v13 草稿，不覆盖 v12。");
		expect(rollbackDialogTitle(11)).toBe("回滚到版本 11");
		const parts = rollbackDialogDescription(
			{ number: 11, author: "林知远", created_at: "2026-12-19T17:40:00" },
			13,
			NOW,
		);
		expect(untrustedPartsPlain(parts)).toBe(
			"用版本 11（林知远 · 12-19 17:40）的内容生成新的版本 13。历史版本保持不变。",
		);
		expect(parts[1]).toEqual({ untrusted: "林知远" });
	});

	it("确认、进行中、完成文案统一写「回滚」", () => {
		expect(ROLLBACK_COPY.confirm(13)).toBe("回滚为版本 13");
		expect(ROLLBACK_COPY.pending).toBe("回滚中…");
		expect(ROLLBACK_COPY.errorPrefix).toBe("回滚失败：");
		expect(ROLLBACK_COPY.draftWarning).toContain("回滚后会被放弃");
		expect(ROLLBACK_COPY.done(1, 3)).toBe("已用版本 1 的内容生成版本 3");
	});
});

describe("「旧能力 → 新入口」对照表", () => {
	it("每个既有能力入口都有且只有一条，old / now 都非空", () => {
		const ids = VERSIONS_ENTRY_MAP.map((e) => e.id);
		expect(ids).toEqual([...VERSIONS_ENTRY_IDS]);
		expect(new Set(ids).size).toBe(ids.length);
		for (const entry of VERSIONS_ENTRY_MAP) {
			expect(entry.old.trim().length).toBeGreaterThan(0);
			expect(entry.now.trim().length).toBeGreaterThan(0);
		}
	});

	it("保留的能力都写明了去向：a/b 参数、恢复版本、只读画布、空态、错误重试", () => {
		const byId = Object.fromEntries(VERSIONS_ENTRY_MAP.map((e) => [e.id, e]));
		expect(byId["version-url"]?.now).toContain("?a=&b=");
		expect(byId.restore?.old).toContain("恢复版本");
		expect(byId.restore?.now).toContain("回滚");
		expect(byId.canvases?.now).toContain("data-mark");
		expect(byId["pick-ab"]?.now).toContain("?a=&b=");
		expect(byId.publish?.now).toContain("保存即生效");
	});
});

describe("Diff 顶部按节点筛选 / 摘要 chip", () => {
	const doc = (
		nodes: { id: string; display_name?: string; url?: string }[],
		edges: { from: string; to: string }[],
	) => ({
		default_agent: "a",
		nodes: nodes.map((n) => ({
			id: n.id,
			kind: "package",
			package: "p",
			node: "x",
			...(n.display_name ? { display_name: n.display_name } : {}),
			inputs: n.url ? { url: n.url } : {},
			position: { x: 0, y: 0 },
		})),
		edges: edges.map((e) => ({ ...e, kind: "chain" })),
	});
	const before = doc(
		[{ id: "fetch", display_name: "拉取快照", url: "https://v1" }, { id: "ping" }, { id: "gone" }],
		[{ from: "fetch", to: "ping" }],
	);
	const after = doc(
		[
			{ id: "fetch", display_name: "拉取快照 v2", url: "https://v2" },
			{ id: "ping", display_name: "探测" },
			{ id: "report" },
		],
		[{ from: "fetch", to: "report" }],
	);
	const diff = diffDocuments(before, after);

	it("「全部」排第一带总行数；每个涉及的节点按差异顺序列出并带行数；设置、连线、注释、布局归「其他变更」", () => {
		const filters = diffFilters(diff);
		expect(filters[0]).toMatchObject({
			id: "all",
			label: "全部",
			count: fieldDiffRows(diff).length,
		});
		// 顺序跟字段差异的行一致：新增的节点、删除的节点、改动的节点，最后是别的变更。
		expect(filters.map((f) => f.id)).toEqual([
			"all",
			"node:report",
			"node:gone",
			"node:fetch",
			"node:ping",
			"other",
		]);
		expect(filters.find((f) => f.id === "node:fetch")).toMatchObject({
			node: { id: "fetch", display_name: "拉取快照 v2" },
			count: 2,
		});
		expect(filters.find((f) => f.id === "node:ping")?.count).toBe(1);
		expect(filters.find((f) => f.id === "node:gone")?.count).toBe(1);
		expect(filters.find((f) => f.id === "node:report")?.count).toBe(1);
		const other = filters.find((f) => f.id === "other");
		expect(other).toMatchObject({ label: "其他变更", count: 2 });
		expect(filters.reduce((n, f) => n + (f.id === "all" ? 0 : f.count), 0)).toBe(filters[0]?.count);
	});

	it("没有变更时只有「全部 0」；没有别的变更时不出现「其他变更」", () => {
		expect(diffFilters({ ...EMPTY })).toEqual([{ id: "all", label: "全部", count: 0 }]);
		const onlyNode = diffDocuments(
			doc([{ id: "a" }], []),
			doc([{ id: "a", display_name: "甲" }], []),
		);
		expect(diffFilters(onlyNode).map((f) => f.id)).toEqual(["all", "node:a"]);
	});

	it("filterFieldDiffRows：按节点只留该节点的行（新增 / 删除 / 字段 / 移动）， другими не задевает；其他只留非节点行", () => {
		const rows = fieldDiffRows(diff);
		expect(filterFieldDiffRows(rows, "all")).toHaveLength(rows.length);
		expect(
			filterFieldDiffRows(rows, "node:fetch").every(
				(r) => filterFieldDiffRows([r], "node:fetch").length === 1,
			),
		).toBe(true);
		expect(filterFieldDiffRows(rows, "node:fetch")).toHaveLength(2);
		expect(filterFieldDiffRows(rows, "node:gone")).toHaveLength(1);
		expect(
			filterFieldDiffRows(rows, "other").every(
				(r) =>
					r.kind === "edge" || r.kind === "moved" || (r.kind === "field" && r.scope !== "node"),
			),
		).toBe(true);
	});
});
