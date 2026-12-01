import { describe, expect, it } from "vitest";
import type { DocNode } from "./flow";
import { cardSubtitle, firstSentence, idParts, KIND_META, nodeTags } from "./node-display";

// 卡片上节点 ID 的两段（开头放不下时截断，结尾整段始终显示）：结尾按分隔符保留整段，不把单词切开。
describe("节点 ID 保留结尾", () => {
	it("保留最后一段；最后一段很短时带上前一段", () => {
		expect(idParts("order_monitor")).toEqual({ head: "order", tail: "_monitor" });
		expect(idParts("resource_monitor")).toEqual({ head: "resource", tail: "_monitor" });
		expect(idParts("stop_subflow_1")).toEqual({ head: "stop", tail: "_subflow_1" });
		expect(idParts("upgrade_strategy_atx_v2")).toEqual({
			head: "upgrade_strategy",
			tail: "_atx_v2",
		});
		expect(idParts("node-2.v3")).toEqual({ head: "node", tail: "-2.v3" });
	});

	it("前一段太长时只保留最后一段；拼起来就是原来的 ID", () => {
		expect(idParts("start_adaptor_restart_1")).toEqual({
			head: "start_adaptor",
			tail: "_restart_1",
		});
		const parts = idParts("build_documentation_1");
		expect(parts).toEqual({ head: "build_documentation", tail: "_1" });
		expect(parts.head + parts.tail).toBe("build_documentation_1");
	});

	it("没有分隔符时保留结尾 6 个字符；短 ID 整个是结尾", () => {
		expect(idParts("verifyreport")).toEqual({ head: "verify", tail: "report" });
		expect(idParts("ping")).toEqual({ head: "", tail: "ping" });
	});

	it("开头只剩一两个字时不拆：整个 ID 是结尾，不会在开头撑出空隙", () => {
		expect(idParts("cleanup")).toEqual({ head: "", tail: "cleanup" });
		expect(idParts("ab_monitor")).toEqual({ head: "", tail: "ab_monitor" });
		// 开头的分隔符不算分段。
		expect(idParts("_hidden")).toEqual({ head: "", tail: "_hidden" });
		expect(idParts("abc_monitor")).toEqual({ head: "abc", tail: "_monitor" });
	});
});

// 历史版本里留着的、已移除种类的节点（ADR 0028）：卡片上只写它是什么。
describe.each(["feishu_notify", "timer", "sleep"] as const)("已移除种类的节点 %s", (kind) => {
	it("卡片头部写「已移除的节点类型」加种类名", () => {
		expect(KIND_META[kind].label).toBe(`已移除的节点类型 ${kind}`);
	});
});

// 卡片第二行（#820）：节点类型的标题，它已经是卡片标题时用备注的第一句，都没有时是节点 ID；不写参数和引用。
describe("卡片第二行", () => {
	it("有显示名称时写节点类型的标题", () => {
		expect(
			cardSubtitle({
				id: "check_disk",
				title: "检查磁盘",
				caption: "Shell 命令",
				note: "先看根分区。",
			}),
		).toEqual({ text: "Shell 命令", source: "type" });
	});

	it("没有显示名称的子流程入口、停止子流程写种类名", () => {
		expect(
			cardSubtitle({ id: "mon", title: "监控", caption: "子流程入口", note: undefined }),
		).toEqual({ text: "子流程入口", source: "type" });
	});

	it("类型标题已经是卡片标题（或和显示名称相同）时写备注的第一句", () => {
		expect(
			cardSubtitle({
				id: "fetch",
				title: "HTTP 检查",
				caption: undefined,
				note: "拉取快照。再比对",
			}),
		).toEqual({ text: "拉取快照。", source: "note" });
		expect(
			cardSubtitle({ id: "fetch", title: "HTTP 检查", caption: "HTTP 检查", note: "拉取快照" }),
		).toEqual({ text: "拉取快照", source: "note" });
	});

	it("都没有时写节点 ID", () => {
		expect(
			cardSubtitle({ id: "entry", title: "入口", caption: undefined, note: undefined }),
		).toEqual({ text: "entry", source: "id" });
	});
});

describe("备注的第一句", () => {
	it("到第一个句末标点为止，带上标点", () => {
		expect(firstSentence("每天 8 点拉取快照！超时 600 秒")).toBe("每天 8 点拉取快照！");
		expect(firstSentence("Pull the snapshot. Then diff")).toBe("Pull the snapshot.");
		expect(firstSentence("要不要重试？看错误码")).toBe("要不要重试？");
	});

	it("只看第一行；版本号里的点不算句末", () => {
		expect(firstSentence("每天 8 点拉取快照\n超时设为 600 秒：镜像很大")).toBe("每天 8 点拉取快照");
		expect(firstSentence("升级到 v1.2 之后再跑")).toBe("升级到 v1.2 之后再跑");
	});
});

// 卡片右上角的标签：Agent 名是别人写的（显示时经 UntrustedText），重试次数、always 是控制台自己的写法。
describe("节点卡片的标签", () => {
	const pkg = (patch: Partial<Extract<DocNode, { kind: "package" }>>): DocNode => ({
		id: "load",
		kind: "package",
		package: "demo",
		node: "load",
		inputs: {},
		always: false,
		...patch,
	});

	it("另选的 Agent 标成别人写的文字，其余不标", () => {
		expect(nodeTags(pkg({ agent: "worker-1", retries: 3, always: true }))).toEqual([
			{ text: "重试 3" },
			{ text: "worker-1", untrusted: true },
			{ text: "always" },
		]);
	});

	it("没有另选 Agent、重试次数是默认值时没有标签", () => {
		expect(nodeTags(pkg({}))).toEqual([]);
	});
});
