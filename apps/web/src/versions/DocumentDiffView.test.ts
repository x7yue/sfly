// 版本对比的显示（#714）：值在自己的边界上处理，认不出来的字段种类按单行、不可信写而不是中止。用真实的 `diffDocuments` 和组件渲染。
import { type DocumentDiff, diffDocuments } from "@sfly/orchestration";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DocumentDiffView } from "./DocumentDiffView";

const ZWJ = String.fromCodePoint(0x200d);
const ZWSP = String.fromCodePoint(0x200b);

const render = (diff: DocumentDiff) =>
	renderToStaticMarkup(
		createElement(DocumentDiffView, { diff, beforeLabel: "版本 1", afterLabel: "版本 2" }),
	);

/** 写出来的字符（`U+200D` 一小块）有哪些。 */
const written = (html: string) =>
	[
		...html.matchAll(
			/data-slot="hidden-character"[^>]*>(?:<[^>]*>)*⟨?(?:<[^>]*>)*(U\+[0-9A-F]{4,6})/g,
		),
	].map((m) => m[1]);

const entry = (params: unknown[]) => ({
	default_agent: "a",
	nodes: [{ id: "entry", kind: "entry", params }],
	edges: [],
});

describe("版本对比的值在自己的边界上处理", () => {
	it("新增的字符串参数，默认值开头是零宽连接符：引号是固定文案，开头的零宽连接符照样写出来", () => {
		const diff = diffDocuments(
			entry([]),
			entry([{ name: "extra", type: "string", default: `${ZWJ}默认值` }]),
		);
		const html = render(diff);
		expect(written(html)).toContain("U+200D");
		expect(html).not.toContain(ZWJ);
	});

	it("对象形式的输入值：JSON 里每个键和字符串值各自处理（键名叫 type 也一样）", () => {
		const doc = (value: unknown) => ({
			default_agent: "a",
			nodes: [{ id: "n", kind: "package", package: "p", node: "x", inputs: { cfg: value } }],
			edges: [],
			packages: { p: "1.0.0" },
		});
		const diff = diffDocuments(doc({ type: "a" }), doc({ [`${ZWJ}k`]: `${ZWJ}v${ZWSP}` }));
		const html = render(diff);
		expect(written(html)).toEqual(expect.arrayContaining(["U+200D", "U+200B"]));
		expect(written(html).filter((c) => c === "U+200D")).toHaveLength(2);
		expect(html).not.toContain(ZWJ);
		expect(html).not.toContain(ZWSP);
	});
});

describe("认不出来的字段种类：单行、不可信，不中止整个视图", () => {
	const withChange = (change: Record<string, unknown>): DocumentDiff =>
		({
			settings: [],
			nodes: {
				added: [],
				removed: [],
				changed: [{ id: "n", kind: "package", changes: [change] }],
			},
			edges: { added: [], removed: [] },
			moved: [],
			annotations: { added: [], removed: [], changed: [] },
		}) as unknown as DocumentDiff;

	for (const kind of ["toString", "没见过的种类", undefined]) {
		it(`kind 是 ${String(kind)}`, () => {
			const html = render(
				withChange({
					path: `x${ZWSP}`,
					...(kind === undefined ? {} : { kind }),
					before: `a${ZWSP}`,
					after: "b",
				}),
			);
			expect(written(html)).toContain("U+200B");
			expect(html).not.toContain(ZWSP);
		});
	}

	it("节点上和对象原型同名的字段（toString、constructor）：差异层给 other", () => {
		const doc = (v: string) => ({
			default_agent: "a",
			nodes: [{ id: "n", kind: "package", package: "p", node: "x", toString: v, constructor: v }],
			edges: [],
		});
		const changes = diffDocuments(doc("1"), doc("2")).nodes.changed[0]?.changes ?? [];
		expect(changes.map((c) => c.kind)).toEqual(["other", "other"]);
	});
});
