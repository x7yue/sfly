// 场景文档里成员写的名字过名字的那张表（src/document-names.ts，#714）：节点的显示名称、子流程的名称、注释框的标题，只查这次新写的
// 或改了的，和上一个版本一样的旧名字照样带过去。字符都用码位造出来，不把看不见的字符直接写在源码里。
import { describe, expect, it } from "vitest";
import { documentNameIssues } from "../src/document-names.js";
import { NewFeishuBotName } from "../src/http/feishu-bots.js";
import { OrchestrationDocument } from "../src/orchestration-document.js";

const RLO = String.fromCodePoint(0x202e);
const ZWSP = String.fromCodePoint(0x200b);

type Doc = Parameters<typeof documentNameIssues>[0];
const doc = (names: { a?: string; sub?: string; box?: string }): Doc => ({
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", ...(names.a === undefined ? {} : { display_name: names.a }) },
		{ id: "s", kind: "subflow_entry", ...(names.sub === undefined ? {} : { name: names.sub }) },
	],
	annotations: names.box === undefined ? [] : [{ id: "box", title: names.box }],
});

describe("场景文档里的名字", () => {
	it("新写的不合格名字各报一条：哪一项、第几个字符、哪个码位，path 指到字段", () => {
		const issues = documentNameIssues(
			doc({ a: `下单${RLO}`, sub: `${ZWSP}监控`, box: "运行" }),
			undefined,
		);
		expect(issues).toEqual([
			{
				path: ["nodes", 1, "display_name"],
				message: expect.stringMatching(/^节点 a 的显示名称的第 3 个字符是 U\+202E：/),
			},
			{
				path: ["nodes", 2, "name"],
				message: expect.stringMatching(/^子流程 s 的名称的第 1 个字符是 U\+200B：/),
			},
		]);
	});

	it("注释框的标题、只有看不见的字符的名字也报；首尾的普通空白不算", () => {
		expect(documentNameIssues(doc({ box: `收盘${RLO}报告` }), undefined)).toEqual([
			{ path: ["annotations", 0, "title"], message: expect.stringContaining("注释框 box 的标题") },
		]);
		expect(documentNameIssues(doc({ a: ZWSP }), undefined)[0]?.message).toContain("U+200B");
		expect(documentNameIssues(doc({ a: "  下单  ", sub: "" }), undefined)).toEqual([]);
	});

	it("查的是存下来的原样字符串：首尾的 U+FEFF、换行、制表符、U+2028、U+0085、U+001C 也拒（trim 会去掉它们）；只有那份空白集合在首尾不算", () => {
		const cp = (c: number) => String.fromCodePoint(c);
		for (const [name, position, label] of [
			[`${cp(0xfeff)}下单`, 1, "U+FEFF"],
			[`下单\n`, 3, "U+000A"],
			[`下单\t`, 3, "U+0009"],
			[`${cp(0x2028)}下单`, 1, "U+2028"],
			[`${cp(0x85)}下单`, 1, "U+0085"],
			[`下单${cp(0x1c)}`, 3, "U+001C"],
			// 普通空白之后的表里字符：位置从去掉首尾空白之后数起。
			[`  下单${cp(0xfeff)}`, 3, "U+FEFF"],
		] as const) {
			expect(documentNameIssues(doc({ a: name }), undefined)).toEqual([
				{
					path: ["nodes", 1, "display_name"],
					message: expect.stringMatching(
						new RegExp(
							`^节点 a 的显示名称的第 ${position} 个字符是 ${label.replace("+", "\\+")}：`,
						),
					),
				},
			]);
		}
		expect(documentNameIssues(doc({ box: `运行${cp(0x2029)}` }), undefined)).toHaveLength(1);
		expect(documentNameIssues(doc({ sub: `\t监控` }), undefined)).toHaveLength(1);
		// 集合里的空白（空格、U+00A0、U+3000、U+2003……）在首尾不算。
		expect(
			documentNameIssues(
				doc({ a: `${cp(0x3000)}下单${cp(0xa0)}`, sub: `${cp(0x2003)}监控 `, box: " 运行" }),
				undefined,
			),
		).toEqual([]);
	});

	it("和上一个版本里同一项一样的旧名字不查：改了别的照样能保存；改了这一项（哪怕改成另一个不合格的）才查", () => {
		const before = doc({ a: `下单${RLO}`, sub: `${ZWSP}监控`, box: `运行${RLO}` });
		expect(documentNameIssues(before, before)).toEqual([]);
		const changed = doc({ a: `下单${RLO}2`, sub: `${ZWSP}监控`, box: `运行${RLO}` });
		expect(documentNameIssues(changed, before).map((i) => i.path)).toEqual([
			["nodes", 1, "display_name"],
		]);
	});

	it("没写名称的子流程用节点 ID 作名称：新出现的、删掉了名称的都按 ID 查；上一个版本里就这样的不查", () => {
		const bare = (id: string, name?: string): Doc => ({
			nodes: [{ id, kind: "subflow_entry", ...(name === undefined ? {} : { name }) }],
		});
		expect(documentNameIssues(bare(`s${RLO}`), undefined)).toEqual([
			{
				path: ["nodes", 0, "id"],
				message: expect.stringMatching(
					/^子流程 s.* 的名称（没写名称，用节点 ID）的第 2 个字符是 U\+202E：/,
				),
			},
		]);
		// 原来写了名称、这次删掉：实际显示的名称变成 ID，算改了。
		expect(documentNameIssues(bare(`s${RLO}`), bare(`s${RLO}`, "监控"))).toHaveLength(1);
		expect(documentNameIssues(bare(`s${RLO}`), bare(`s${RLO}`))).toEqual([]);
		expect(documentNameIssues(bare("sub"), undefined)).toEqual([]);
	});

	it("先经过请求解码（OrchestrationDocument）再查：显示名称、注释框标题首尾的 U+FEFF、制表符不被去掉，照样报；集合里的空白去掉", () => {
		const raw = {
			default_agent: "agent-a",
			nodes: [
				{ id: "entry", kind: "entry", display_name: `${String.fromCodePoint(0xfeff)}入口` },
				{
					id: "a",
					kind: "package",
					package: "stub",
					node: "echo",
					inputs: {},
					display_name: `${String.fromCodePoint(0x3000)}等一下 `,
				},
			],
			edges: [{ from: "entry", to: "a", kind: "chain" }],
			annotations: [{ id: "box", title: "标题\t", nodes: ["a"] }],
			packages: { stub: "1.0.0" },
		};
		const parsed = OrchestrationDocument.parse(raw);
		expect(parsed.nodes.map((n) => ("display_name" in n ? n.display_name : undefined))).toEqual([
			`${String.fromCodePoint(0xfeff)}入口`,
			"等一下",
		]);
		expect(parsed.annotations?.[0]?.title).toBe("标题\t");
		expect(documentNameIssues(parsed, undefined).map((i) => i.message)).toEqual([
			expect.stringMatching(/^节点 entry 的显示名称的第 1 个字符是 U\+FEFF：/),
			expect.stringMatching(/^注释框 box 的标题的第 3 个字符是 U\+0009：/),
		]);
	});

	it("没写名称的子流程按实际显示的名称（节点 ID 原样）查：ID 以 U+FEFF 开头、以换行结尾都拒", () => {
		const bare = (id: string): Doc => ({ nodes: [{ id, kind: "subflow_entry" }] });
		expect(documentNameIssues(bare(`${String.fromCodePoint(0xfeff)}sub`), undefined)).toEqual([
			{
				path: ["nodes", 0, "id"],
				message: expect.stringMatching(/的名称（没写名称，用节点 ID）的第 1 个字符是 U\+FEFF：/),
			},
		]);
		expect(documentNameIssues(bare("sub\n"), undefined)).toEqual([
			{
				path: ["nodes", 0, "id"],
				message: expect.stringMatching(/的名称（没写名称，用节点 ID）的第 4 个字符是 U\+000A：/),
			},
		]);
	});

	it("同名的项按节点 ID 对：旧名字挪到另一个节点上算新写的", () => {
		const before: Doc = { nodes: [{ id: "a", kind: "package", display_name: `x${RLO}` }] };
		const moved: Doc = { nodes: [{ id: "b", kind: "package", display_name: `x${RLO}` }] };
		expect(documentNameIssues(moved, before)).toHaveLength(1);
	});

	it("合格的名字（中文、空格、带零宽连接符的表情）不报", () => {
		const family = [0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467].map((c) => String.fromCodePoint(c));
		expect(
			documentNameIssues(
				doc({ a: "下单 · 第 2 步", sub: family.join(""), box: "运行" }),
				undefined,
			),
		).toEqual([]);
	});
});

describe("新登记的飞书机器人名称", () => {
	it("过名字的那张表：不合格时说出第几个字符；合格的照常", () => {
		const bad = NewFeishuBotName.safeParse(`告警${RLO}`);
		expect(bad.success).toBe(false);
		expect(bad.error?.issues[0]?.message).toMatch(/^机器人的名称的第 3 个字符是 U\+202E：/);
		expect(NewFeishuBotName.parse(" 告警群 ")).toBe("告警群");
	});
});
