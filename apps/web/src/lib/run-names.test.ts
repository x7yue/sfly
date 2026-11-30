// 运行里拼进一句话的名字（#714 第 2 部分）：分段写法拼起来和原来的字符串一字不差；每个成员写的值在自己的边界上处理。
import { chainLabel, namedChainLabel, nameWithId, subflowLabel } from "@sfly/orchestration";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MemberText } from "#/components/untrusted-text";
import { failureSummary, type RunFailure } from "#/monitor/run-model";
import { Truncate } from "@/components/ui/truncate";
import { FOCUS } from "./copy";
import { MEMBER_FIELD, member, memberPlain } from "./member-fields";
import { chainNameParts, namedChainParts, nodeNameParts, subflowNameParts } from "./run-names";
import { partsText, untrustedPartsPlain, untrustedPlain } from "./untrusted-text";

const ZWJ = String.fromCodePoint(0x200d);
const ZWSP = String.fromCodePoint(0x200b);

describe("分段写法拼起来和原来的字符串一样", () => {
	it("节点：「显示名称（节点 ID）」，没有显示名称、只有空白或就是节点 ID 时只写节点 ID", () => {
		for (const [id, name] of [
			["load", undefined],
			["load", "压测"],
			["load", "load"],
			["load", "  "],
			["load", " 压测 "],
		] as const) {
			expect(partsText(nodeNameParts({ node_id: id, display_name: name }))).toBe(
				nameWithId(id, name),
			);
		}
	});

	it("链：主链、子流程、空名称的子流程、没有名称字段的旧版本、带实例短 ID", () => {
		for (const chain of [
			{ chain_id: "main", subflow: false },
			{ chain_id: "sub", subflow: true, name: "监控" },
			{ chain_id: "sub", subflow: true, name: "" },
			{ chain_id: "sub", subflow: true, name: null },
			{ chain_id: "sub", subflow: true },
		]) {
			expect(partsText(chainNameParts(chain))).toBe(chainLabel(chain));
			expect(partsText(chainNameParts(chain, "6f1c2d3e-0000"))).toBe(
				chainLabel(chain, "6f1c2d3e-0000"),
			);
		}
		for (const name of [null, "监控", ""]) {
			expect(partsText(namedChainParts(name))).toBe(namedChainLabel(name));
		}
		for (const name of ["监控", ""]) {
			expect(partsText(subflowNameParts(name))).toBe(subflowLabel({ id: "x", name }));
		}
	});

	it("失败摘要、关注项「需要注意」的原因：措辞不变", () => {
		const failure = {
			node: { node_id: "verify" },
			attempt: 2,
			message: "AssertionError: 仍然漏拦",
		} as RunFailure;
		expect(partsText(failureSummary(failure))).toBe(
			"失败于 verify（第 2 次尝试）· AssertionError: 仍然漏拦",
		);
		expect(partsText(failureSummary({ ...failure, attempt: null }))).toBe(
			"失败于 verify · AssertionError: 仍然漏拦",
		);
		const node = nodeNameParts({ node_id: "load" });
		expect(partsText(FOCUS.failedDetail(node, ""))).toBe("load 失败。");
		expect(partsText(FOCUS.retryDetail(node, "10:00:01", 2, "boom"))).toBe(
			"load 在 10:00:01 开始重试（第 2 次尝试），上一次尝试失败：boom",
		);
		expect(partsText(FOCUS.logDetail(node, "WARN", "10:00:01", "慢", 3))).toBe(
			"load 的 WARN（10:00:01）：慢 · 这次尝试共有 3 条 WARN / ERROR",
		);
		expect(partsText(FOCUS.viewNodeAttempts(node))).toBe("在详情里查看 load 的尝试");
		expect(partsText(FOCUS.viewNodeLogs(node))).toBe("在详情里查看 load 的日志");
	});
});

describe("每个成员写的值在自己的边界上处理", () => {
	it("节点 ID 开头的零宽连接符：拼在「（」后面整句处理会漏掉，分段时写出来", () => {
		const node = { node_id: `${ZWJ}load`, display_name: "压测" };
		expect(untrustedPartsPlain(nodeNameParts(node))).toBe("压测（⟨U+200D⟩load）");
		expect(untrustedPlain(nameWithId(node.node_id, node.display_name))).toBe(`压测（${ZWJ}load）`);
	});

	it("子流程名称开头的零宽连接符：拼在「子流程 」后面也按自己的开头判断", () => {
		const parts = chainNameParts(
			{ chain_id: "sub", subflow: true, name: `${ZWJ}监控` },
			"6f1c2d3e",
		);
		expect(untrustedPartsPlain(parts)).toBe("子流程 ⟨U+200D⟩监控 · 6f1c2d3e");
	});

	it("Truncate parts：截断的那一行和悬停的全文都按段处理", () => {
		const html = renderToStaticMarkup(
			createElement(Truncate, {
				parts: [member("scenario.name", `${ZWJ}压测`), ...nodeNameParts({ node_id: `a${ZWSP}` })],
			}),
		);
		expect(html).toContain("U+200D");
		expect(html).toContain("U+200B");
		expect(html).not.toContain(ZWJ);
		expect(html).not.toContain(ZWSP);
	});
});

describe("字段表：名称单行，正文多行", () => {
	it("名称里的换行、制表符写出来；正文里的照常显示，零宽空格两种都写出来", () => {
		expect(MEMBER_FIELD["scenario.name"]).toBe("line");
		expect(MEMBER_FIELD["scenario.description"]).toBe("text");
		expect(memberPlain("scenario.name", `a\tb${ZWSP}`)).toBe("a⟨U+0009⟩b⟨U+200B⟩");
		expect(memberPlain("scenario.description", `a\nb\tc${ZWSP}`)).toBe("a\nb\tc⟨U+200B⟩");
		const line = renderToStaticMarkup(
			createElement(MemberText, { field: "node.display_name", text: "a\nb" }),
		);
		expect(line).toContain("U+000A");
		const text = renderToStaticMarkup(
			createElement(MemberText, { field: "param.description", text: "a\nb" }),
		);
		expect(text).not.toContain("U+000A");
	});
});
