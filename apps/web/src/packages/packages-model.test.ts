import type { OrchestrationSummary, PackageSummary, PackageVersionSummary } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { untrustedPartsPlain } from "#/lib/untrusted-text";
import {
	PACKAGE_ENTRY_IDS,
	PACKAGE_ENTRY_MAP,
	PACKAGES_EMPTY,
	PACKAGES_IMPORT,
	packageHeaderSubtitle,
	packageOverview,
	packageRefCount,
	packageReferences,
	packageRows,
	packageTabs,
	selectPackage,
	shaShort,
	versionRows,
} from "./packages-model";

const NOW = new Date("2026-12-23T06:00:00.000Z");
const at = (iso: string) => iso;

function version(
	version: string,
	patch: Partial<PackageVersionSummary> = {},
): PackageVersionSummary {
	return {
		version,
		sha256: "9f2c111122223333444455556666777788889999aaaabbbbccccddddeeee4a1e",
		size: 2048,
		published_at: at("2026-12-20T01:12:00.000Z"),
		nodes: [{ name: "http_check", title: "HTTP 检查" }],
		locked_orchestrations: 0,
		...patch,
	};
}

function pkg(name: string, patch: Partial<PackageSummary> = {}): PackageSummary {
	return {
		name,
		public: false,
		latest_version: "1.2.0",
		versions: [version("1.2.0")],
		...patch,
	};
}

const core = pkg("flow-core", {
	versions: [
		version("1.2.0", { locked_orchestrations: 10, published_at: "2026-12-20T01:12:00.000Z" }),
		version("1.1.4", { locked_orchestrations: 4, published_at: "2026-12-08T08:20:00.000Z" }),
		version("1.1.2", { locked_orchestrations: 0, published_at: "2026-11-02T02:04:00.000Z" }),
	],
});
const std = pkg("sfly-std", {
	public: true,
	latest_version: "2.1.0",
	versions: [
		version("2.1.0", {
			locked_orchestrations: 11,
			published_at: "2026-12-02T02:00:00.000Z",
			nodes: [{ name: "a", title: "A" }],
		}),
	],
});

const orchestrations: OrchestrationSummary[] = [
	{
		id: "o1",
		name: "混合压测",
		description: "",
		head_version: 12,
		created_at: "2026-12-01T00:00:00.000Z",
		archived_at: null,
		run_notification: { bot: null, trigger: "failed", title: "", note: "" },
		updated_at: "2026-12-20T06:02:00.000Z",
		node_count: 1,
		subflow_count: 0,
		structure: { nodes: [], edges: [] },
		default_agent: null,
		agents: [],
		last_run: null,
	},
	{
		id: "o2",
		name: "冒烟回归",
		description: "",
		head_version: 12,
		created_at: "2026-12-02T00:00:00.000Z",
		archived_at: null,
		run_notification: { bot: null, trigger: "failed", title: "", note: "" },
		updated_at: "2026-12-19T06:02:00.000Z",
		node_count: 1,
		subflow_count: 0,
		structure: { nodes: [], edges: [] },
		default_agent: null,
		agents: [],
		last_run: null,
	},
	{
		id: "o3",
		name: "不用 flow-core 的场景",
		description: "",
		head_version: 3,
		created_at: "2026-12-03T00:00:00.000Z",
		archived_at: null,
		run_notification: { bot: null, trigger: "failed", title: "", note: "" },
		updated_at: "2026-12-18T06:02:00.000Z",
		node_count: 1,
		subflow_count: 0,
		structure: { nodes: [], edges: [] },
		default_agent: null,
		agents: [],
		last_run: null,
	},
];
const heads: (Record<string, string> | undefined)[] = [
	{ "flow-core": "1.2.0" },
	{ "flow-core": "1.1.4" },
	{ other: "1.0.0" },
];

describe("包表行模型", () => {
	it("包名 + 最新版本粘连、来源、引用数（各版本锁定数相加）、最近更新时间", () => {
		const rows = packageRows([std, core], NOW);
		expect(rows.map((r) => r.name)).toEqual(["flow-core", "sfly-std"]);
		expect(rows[0]).toMatchObject({
			label: "flow-core v1.2.0",
			sourceLabel: "本项目",
			public: false,
			refs: 14,
			nodes: 1,
		});
		expect(rows[1]).toMatchObject({
			label: "sfly-std v2.1.0",
			sourceLabel: "公共项目",
			public: true,
			refs: 11,
		});
		// 最近更新取所有版本里最晚的发布时间（不是版本号最大的那个）
		expect(rows[0]?.updatedAt).toMatch(/^12-20 \d{2}:12$/);
	});

	it("本项目在前、公共项目在后，同组保持接口给的顺序", () => {
		const rows = packageRows([pkg("b"), std, pkg("a")], NOW);
		expect(rows.map((r) => r.name)).toEqual(["b", "a", "sfly-std"]);
	});

	it("引用计数：所有版本的场景锁定数相加；没有版本时为 0", () => {
		expect(packageRefCount(core)).toBe(14);
		expect(packageRefCount(pkg("empty", { versions: [] }))).toBe(0);
	});

	it("默认选中第一个包；name 命中时选中它；找不到时退回第一个", () => {
		const rows = packageRows([core, std], NOW);
		expect(selectPackage(rows, undefined)?.name).toBe("flow-core");
		expect(selectPackage(rows, "sfly-std")?.name).toBe("sfly-std");
		expect(selectPackage(rows, "gone")?.name).toBe("flow-core");
		expect(selectPackage([], undefined)).toBeUndefined();
	});

	it("页头副题：项目、已安装数、本项目与公共项目数", () => {
		const parts = packageHeaderSubtitle("交易系统测试", [core, std]);
		expect(untrustedPartsPlain(parts)).toBe("交易系统测试 · 2 个已安装 · 本项目 1 · 公共项目 1");
	});
});

describe("详情面板 tab 与版本/引用展示", () => {
	it("三 tab：概览 / 版本 N / 引用 N（版本数是全部版本，引用数是场景锁定数之和）", () => {
		expect(packageTabs(core)).toEqual([
			{ id: "overview", label: "概览", count: undefined },
			{ id: "versions", label: "版本", count: 3 },
			{ id: "refs", label: "引用", count: 14 },
		]);
	});

	it("版本行：按版本号从新到旧，标出当前与最新，锁定数、大小、sha256 短码", () => {
		const rows = versionRows(core, "1.1.4", NOW);
		expect(rows.map((r) => r.version)).toEqual(["1.2.0", "1.1.4", "1.1.2"]);
		expect(rows[0]).toMatchObject({ isCurrent: false, isLatest: true, locked: 10 });
		expect(rows[1]).toMatchObject({ isCurrent: true, isLatest: false, locked: 4 });
		expect(rows[1]?.lockedText).toBe("4 个场景锁定了这个版本");
		expect(rows[2]?.lockedText).toBe("没有场景锁定这个版本");
		expect(rows[0]?.size).toBe("2.0 KB");
		expect(rows[0]?.sha).toBe("9f2c…4a1e");
		expect(rows[0]?.shaFull).toBe(version("1.2.0").sha256);
		expect(rows[0]?.publishedAt).toMatch(/^12-20 \d{2}:12$/);
	});

	it("没有传版本时当前是最新版本", () => {
		const rows = versionRows(core, undefined, NOW);
		expect(rows[0]).toMatchObject({ version: "1.2.0", isCurrent: true, isLatest: true });
	});

	it("sha256 短码：前 4 位 + … + 后 4 位；不足 9 位原样显示", () => {
		expect(shaShort("9f2c111122223333444455556666777788889999aaaabbbbccccddddeeee4a1e")).toBe(
			"9f2c…4a1e",
		);
		expect(shaShort("abcd1234")).toBe("abcd1234");
	});

	it("概览 KV：包 ID、来源（含 sha256 短码）、发布时间与版本、大小", () => {
		const v = core.versions[0] as PackageVersionSummary;
		const kv = packageOverview(core, v, NOW);
		expect(kv.map((r) => r.label)).toEqual(["包 ID", "来源", "发布时间", "大小"]);
		expect(kv.map((r) => untrustedPartsPlain(r.value))).toEqual([
			"flow-core",
			"本项目 · sha256:9f2c…4a1e",
			`12-20 ${new Date(v.published_at).getHours().toString().padStart(2, "0")}:12 · v1.2.0`,
			"2.0 KB",
		]);
		expect(packageOverview(std, std.versions[0] as PackageVersionSummary, NOW)[1]).toMatchObject({
			label: "来源",
			title: (std.versions[0] as PackageVersionSummary).sha256,
		});
		expect(
			untrustedPartsPlain(
				packageOverview(std, std.versions[0] as PackageVersionSummary, NOW)[1]?.value ?? [],
			),
		).toBe("公共项目 · sha256:9f2c…4a1e");
	});

	it("引用：按场景最新版本锁定的包名找场景，带场景版本；不引用的不列", () => {
		const refs = packageReferences("flow-core", orchestrations, heads);
		expect(refs).toEqual([
			{ orchestrationId: "o1", name: "混合压测", version: "v12" },
			{ orchestrationId: "o2", name: "冒烟回归", version: "v12" },
		]);
		expect(
			packageReferences("flow-core", orchestrations, [undefined, undefined, undefined]),
		).toEqual([]);
	});
});

describe("空态、导入弹窗与「旧能力 → 新入口」对照表", () => {
	it("空态文案指向发布命令，不写「暂无数据」", () => {
		expect(PACKAGES_EMPTY.title).toBe("还没有发布节点包");
		expect(PACKAGES_EMPTY.description).toContain("uv run sfly publish");
		expect(PACKAGES_EMPTY.description).not.toContain("暂无数据");
	});

	it("导入弹窗：标题「导入节点包」，命令是 uv run sfly publish", () => {
		expect(PACKAGES_IMPORT.title).toBe("导入节点包");
		expect(PACKAGES_IMPORT.command).toBe("uv run sfly publish");
		expect(PACKAGES_IMPORT.description).toContain("命令行");
	});

	it("对照表：每个既有能力入口都有且只有一条，old / now 都非空", () => {
		const ids = PACKAGE_ENTRY_MAP.map((e) => e.id);
		expect(ids).toEqual([...PACKAGE_ENTRY_IDS]);
		expect(new Set(ids).size).toBe(ids.length);
		for (const entry of PACKAGE_ENTRY_MAP) {
			expect(entry.old.trim().length).toBeGreaterThan(0);
			expect(entry.now.trim().length).toBeGreaterThan(0);
		}
		const all = PACKAGE_ENTRY_MAP.map((e) => `${e.id}:${e.old}:${e.now}`).join("\n");
		for (const key of [
			"package-list",
			"package-detail",
			"node-types",
			"versions",
			"version-url",
			"locked-count",
			"public-badge",
			"keyboard-nav",
			"empty-state",
			"error-retry",
			"sha256",
			"import-entry",
		]) {
			expect(all).toContain(key);
		}
	});
});
