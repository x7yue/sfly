import type { DocumentDiff } from "@sfly/orchestration";
import { diffDocuments } from "@sfly/orchestration";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FieldDiffView } from "./FieldDiffView";

const render = (diff: DocumentDiff, filter?: Parameters<typeof FieldDiffView>[0]["filter"]) =>
	renderToStaticMarkup(createElement(FieldDiffView, { diff, filter }));

const EMPTY: DocumentDiff = {
	settings: [],
	nodes: { added: [], removed: [], changed: [] },
	edges: { added: [], removed: [] },
	moved: [],
	annotations: { added: [], removed: [], changed: [] },
};

/** 去掉标签、还原实体后的文字。 */
const text = (html: string) =>
	html
		.replace(/<[^>]*>/g, "")
		.replaceAll("&quot;", '"')
		.replaceAll("&#x27;", "'")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&amp;", "&");

describe("字段级并排 diff", () => {
	it("改动的字段：标签带节点名，旧值在 del 里、新值在 ins 里，两列对齐的网格", () => {
		const html = render({
			...EMPTY,
			nodes: {
				added: [],
				removed: [],
				changed: [
					{
						id: "fetch",
						kind: "package",
						display_name: "拉取快照",
						changes: [
							{
								path: "inputs.url",
								kind: "input",
								key: "url",
								before: "https://example.test/v1",
								after: "https://example.test/v2",
							},
						],
					},
				],
			},
		});
		expect(html).toContain("lg:grid-cols-[minmax(0,1fr)_44px_minmax(0,1fr)]");
		const del = /<del[^>]*>([\s\S]*?)<\/del>/.exec(html)?.[1] ?? "";
		const ins = /<ins[^>]*>([\s\S]*?)<\/ins>/.exec(html)?.[1] ?? "";
		expect(text(del)).toBe("https://example.test/v1");
		expect(text(ins)).toBe("https://example.test/v2");
		expect(html).toContain("border-primary bg-selection");
		expect(html).toContain("border-border bg-secondary");
		expect(text(html)).toContain("拉取快照（fetch） · 参数 url");
		expect(html.indexOf("<del")).toBeLessThan(html.indexOf("<ins"));
	});

	it("新增的字段：旧值框写「—」，新值在 ins 里；删除的字段反过来", () => {
		const html = render({
			...EMPTY,
			nodes: {
				added: [],
				removed: [],
				changed: [
					{
						id: "n",
						kind: "package",
						changes: [
							{ path: "note", kind: "text", before: undefined, after: "新备注" },
							{ path: "display_name", kind: "name", before: "旧名", after: undefined },
						],
					},
				],
			},
		});
		const boxes = [...html.matchAll(/<(del|ins)[^>]*>([\s\S]*?)<\/\1>/g)].map((m) => [
			m[1],
			text(m[2] ?? "").trim(),
		]);
		expect(boxes).toEqual([
			["del", "—"],
			["ins", "新备注"],
			["del", "旧名"],
			["ins", "—"],
		]);
	});

	it("新增 / 删除的节点：整行在一边，另一边是「—」", () => {
		const html = render({
			...EMPTY,
			nodes: {
				added: [{ id: "report", kind: "package", display_name: "生成报告" }],
				removed: [{ id: "sub_ping", kind: "package" }],
				changed: [],
			},
		});
		expect(text(html)).toContain("新增节点");
		expect(text(html)).toContain("生成报告（report）（包节点）");
		expect(text(html)).toContain("删除节点");
		expect(text(html)).toContain("sub_ping（包节点）");
		expect(html.match(/<del/g)).toHaveLength(2);
		expect(html.match(/<ins/g)).toHaveLength(2);
	});

	it("连线、注释框、布局各成一行；调度连线写「（调度）」", () => {
		const html = render({
			...EMPTY,
			edges: {
				added: [{ from: "a", to: "b", kind: "dispatch" }],
				removed: [{ from: "c", to: "d", kind: "chain" }],
			},
			annotations: {
				added: [{ id: "annotation_3", title: "对账" }],
				removed: [{ id: "annotation_2", title: "旧的一段" }],
				changed: [],
			},
			moved: ["n1", "n2"],
		});
		const plain = text(html);
		expect(plain).toContain("新增连线");
		expect(plain).toContain("a → b（调度）");
		expect(plain).toContain("删除连线");
		expect(plain).toContain("c → d");
		expect(plain).toContain("新增注释框");
		expect(plain).toContain("对账（annotation_3）");
		expect(plain).toContain("删除注释框");
		expect(plain).toContain("旧的一段（annotation_2）");
		expect(plain).toContain("布局");
		expect(plain).toContain("n1、n2");
	});

	it("注释框的颜色缺省按灰色算：改前、改后都是颜色名", () => {
		const html = render({
			...EMPTY,
			annotations: {
				added: [],
				removed: [],
				changed: [
					{
						id: "a1",
						title: "注释",
						changes: [{ path: "color", kind: "color", before: undefined, after: "green" }],
					},
				],
			},
		});
		const boxes = [...html.matchAll(/<(del|ins)[^>]*>([\s\S]*?)<\/\1>/g)].map((m) =>
			text(m[2] ?? "").trim(),
		);
		expect(boxes).toEqual(["灰", "绿"]);
	});

	it("别人写的值里的看不见字符照样写出来（新值、节点名）", () => {
		const ZWJ = String.fromCodePoint(0x200d);
		const doc = (cfg: string) => ({
			default_agent: "a",
			nodes: [{ id: "n", kind: "package", package: "p", node: "x", inputs: { cfg } }],
			edges: [],
		});
		const diff = diffDocuments(doc("a"), doc(`${ZWJ}x`));
		const html = render(diff);
		expect(html).not.toContain(ZWJ);
		expect(html).toContain("U+200D");
	});

	it("按节点筛选：只显示该节点的变更；「其他变更」只显示不属于节点的行；默认「全部」", () => {
		const diff: DocumentDiff = {
			...EMPTY,
			nodes: {
				added: [{ id: "report", kind: "package" }],
				removed: [],
				changed: [
					{
						id: "fetch",
						kind: "package",
						changes: [{ path: "inputs.url", kind: "input", key: "url", before: "a", after: "b" }],
					},
				],
			},
			edges: { added: [{ from: "ping", to: "report", kind: "chain" }], removed: [] },
		};
		const items = (html: string) => (html.match(/<li /g) ?? []).length;
		expect(items(render(diff))).toBe(3);
		const fetchOnly = render(diff, "node:fetch");
		expect(items(fetchOnly)).toBe(1);
		expect(text(fetchOnly)).toContain("参数 url");
		expect(text(fetchOnly)).not.toContain("新增节点");
		const reportOnly = render(diff, "node:report");
		expect(items(reportOnly)).toBe(1);
		expect(text(reportOnly)).toContain("新增节点");
		const other = render(diff, "other");
		expect(items(other)).toBe(1);
		expect(text(other)).toContain("新增连线");
	});
});
