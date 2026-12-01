import { describe, expect, it } from "vitest";
import {
	type DocumentDiff,
	type FieldChange,
	isEmptyDiff,
	diffDocuments as realDiff,
} from "../src/index.js";

/** 这个文件里大部分用例只看路径和前后值：去掉字段种类（`kind`、`key`、`item`，另有一组用例专门查它们）。 */
const plain = ({ kind: _kind, key: _key, item: _item, ...rest }: FieldChange) => rest;
const diffDocuments = (...args: Parameters<typeof realDiff>): DocumentDiff => {
	const diff = realDiff(...args);
	const strip = <T extends { changes: FieldChange[] }>(x: T) => ({
		...x,
		changes: x.changes.map(plain),
	});
	return {
		...diff,
		settings: diff.settings.map(plain),
		nodes: { ...diff.nodes, changed: diff.nodes.changed.map(strip) },
		annotations: { ...diff.annotations, changed: diff.annotations.changed.map(strip) },
	} as unknown as DocumentDiff;
};

const base = {
	default_agent: "agent-a",
	nodes: [
		{
			id: "entry",
			kind: "entry",
			params: [{ name: "url", type: "string", required: true, secret: false }],
			position: { x: 0, y: 0 },
		},
		{
			id: "check",
			kind: "package",
			package: "http",
			node: "check",
			always: false,
			inputs: { url: "${{ params.url }}", retries: 1 },
			position: { x: 280, y: 0 },
		},
		{
			id: "notify",
			kind: "package",
			package: "im",
			node: "send",
			always: false,
			inputs: {},
			position: { x: 560, y: 0 },
		},
	],
	edges: [
		{ from: "entry", to: "check", kind: "chain" },
		{ from: "check", to: "notify", kind: "chain" },
	],
	packages: { http: "1.0.0", im: "0.3.0" },
} as const;

describe("场景文档差异", () => {
	it("相同内容没有差异", () => {
		const diff = diffDocuments(base, JSON.parse(JSON.stringify(base)));
		expect(isEmptyDiff(diff)).toBe(true);
		expect(diff).toEqual({
			settings: [],
			nodes: { added: [], removed: [], changed: [] },
			edges: { added: [], removed: [] },
			moved: [],
			annotations: { added: [], removed: [], changed: [] },
		});
	});

	it("列出新增、删除的节点和连线", () => {
		const after = {
			...base,
			nodes: [base.nodes[0], base.nodes[1], { id: "stop_1", kind: "stop_subflow", always: false }],
			edges: [
				{ from: "entry", to: "check", kind: "chain" },
				{ from: "check", to: "stop_1", kind: "chain" },
			],
			packages: { http: "1.0.0" },
		};
		expect(diffDocuments(base, after)).toEqual({
			settings: [{ path: "packages.im", before: "0.3.0", after: undefined }],
			nodes: {
				added: [{ id: "stop_1", kind: "stop_subflow" }],
				removed: [{ id: "notify", kind: "package" }],
				changed: [],
			},
			edges: {
				added: [{ from: "check", to: "stop_1", kind: "chain" }],
				removed: [{ from: "check", to: "notify", kind: "chain" }],
			},
			moved: [],
			annotations: { added: [], removed: [], changed: [] },
		});
	});

	it("逐项列出节点参数、入口参数、Agent 与编排设置的变化", () => {
		const after = {
			...base,
			default_agent: "agent-b",
			nodes: [
				{
					...base.nodes[0],
					params: [
						{ name: "url", type: "string", required: false, secret: false },
						{ name: "token", type: "string", required: true, secret: true },
					],
				},
				{
					...base.nodes[1],
					agent: "agent-c",
					inputs: { url: "http://example.test", timeout_s: 5 },
				},
				base.nodes[2],
			],
			packages: { http: "1.1.0", im: "0.3.0" },
		};
		expect(diffDocuments(base, after)).toEqual({
			settings: [
				{ path: "default_agent", before: "agent-a", after: "agent-b" },
				{ path: "packages.http", before: "1.0.0", after: "1.1.0" },
			],
			nodes: {
				added: [],
				removed: [],
				changed: [
					{
						id: "entry",
						kind: "entry",
						changes: [
							{ path: "params.url.required", before: true, after: false },
							{
								path: "params.token",
								before: undefined,
								after: { name: "token", type: "string", required: true, secret: true },
							},
						],
					},
					{
						id: "check",
						kind: "package",
						changes: [
							{ path: "inputs.url", before: "${{ params.url }}", after: "http://example.test" },
							{ path: "inputs.retries", before: 1, after: undefined },
							{ path: "inputs.timeout_s", before: undefined, after: 5 },
							{ path: "agent", before: undefined, after: "agent-c" },
						],
					},
				],
			},
			edges: { added: [], removed: [] },
			moved: [],
			annotations: { added: [], removed: [], changed: [] },
		});
	});

	it("只移动了节点时差异只有布局", () => {
		const after = {
			...base,
			nodes: [base.nodes[0], { ...base.nodes[1], position: { x: 300, y: 40 } }, base.nodes[2]],
		};
		const diff = diffDocuments(base, after);
		expect(diff.moved).toEqual(["check"]);
		expect(isEmptyDiff(diff)).toBe(false);
		expect(isEmptyDiff(diff, { ignoreLayout: true })).toBe(true);
	});

	it("省略的字段按默认值比较", () => {
		const sparse = {
			default_agent: "agent-a",
			nodes: [
				{
					id: "entry",
					kind: "entry",
					params: [{ name: "url", type: "string", required: true }],
					position: { x: 0, y: 0 },
				},
				{
					id: "check",
					kind: "package",
					package: "http",
					node: "check",
					inputs: { url: "${{ params.url }}", retries: 1 },
					position: { x: 280, y: 0 },
				},
				{
					id: "notify",
					kind: "package",
					package: "im",
					node: "send",
					position: { x: 560, y: 0 },
				},
			],
			edges: base.edges,
			packages: base.packages,
		};
		expect(isEmptyDiff(diffDocuments(base, sparse))).toBe(true);
	});

	it("子流程名称的变化；没有名称字段的旧版本以节点 ID 作为名称比较", () => {
		const withSubflow = (name?: string) => ({
			...base,
			nodes: [
				...base.nodes,
				{ id: "spawn", kind: "async", params: {} },
				name === undefined
					? { id: "sub", kind: "subflow_entry", params: [] }
					: { id: "sub", kind: "subflow_entry", name, params: [] },
			],
		});
		expect(diffDocuments(withSubflow("监控"), withSubflow("压测监控")).nodes.changed).toEqual([
			{
				id: "sub",
				kind: "subflow_entry",
				display_name: "压测监控",
				changes: [{ path: "name", before: "监控", after: "压测监控" }],
			},
		]);
		expect(diffDocuments(withSubflow(), withSubflow("监控")).nodes.changed).toEqual([
			{
				id: "sub",
				kind: "subflow_entry",
				display_name: "监控",
				changes: [{ path: "name", before: "sub", after: "监控" }],
			},
		]);
		expect(isEmptyDiff(diffDocuments(withSubflow(), withSubflow("sub")))).toBe(true);
	});
	it("只改显示名称也算有修改：列出前后的名称；去掉首尾空白后相同的写法不算", () => {
		const named = (display_name?: string) => ({
			...base,
			nodes: base.nodes.map((n) => (n.id === "check" ? { ...n, display_name } : n)),
		});
		const diff = diffDocuments(named("创建测试用户"), named("查询测试用户"));
		expect(isEmptyDiff(diff)).toBe(false);
		expect(isEmptyDiff(diff, { ignoreLayout: true })).toBe(false);
		expect(diff.nodes.changed).toEqual([
			{
				id: "check",
				kind: "package",
				display_name: "查询测试用户",
				changes: [{ path: "display_name", before: "创建测试用户", after: "查询测试用户" }],
			},
		]);
		expect(diff.moved).toEqual([]);
		expect(diffDocuments(named(), named("创建测试用户")).nodes.changed[0]?.changes).toEqual([
			{ path: "display_name", before: undefined, after: "创建测试用户" },
		]);
		expect(isEmptyDiff(diffDocuments(named("创建测试用户"), named(" 创建测试用户 ")))).toBe(true);
		expect(isEmptyDiff(diffDocuments(named(), named("   ")))).toBe(true);
	});

	it("改注释框的颜色也算有修改；不写颜色和写 gray 都是灰色，不算修改", () => {
		const colored = (color?: string) => ({
			...base,
			annotations: [{ id: "a1", title: "检查", nodes: ["check"], ...(color ? { color } : {}) }],
		});
		expect(diffDocuments(colored(), colored("blue")).annotations.changed).toEqual([
			{ id: "a1", title: "检查", changes: [{ path: "color", before: undefined, after: "blue" }] },
		]);
		expect(diffDocuments(colored("blue"), colored("pink")).annotations.changed[0]?.changes).toEqual(
			[{ path: "color", before: "blue", after: "pink" }],
		);
		expect(isEmptyDiff(diffDocuments(colored(), colored("gray")))).toBe(true);
		expect(isEmptyDiff(diffDocuments(colored("gray"), colored()))).toBe(true);
	});

	it("升级前保存的文档带着已移除的顶层字段 sticky_notes（ADR 0028）：不参与比较，只差它的两份文档没有差异", () => {
		const withNotes = (...sticky_notes: ({ id: string } & Record<string, unknown>)[]) => ({
			...base,
			sticky_notes,
		});
		const before = withNotes({
			id: "s1",
			title: "跑之前",
			text: "- 一\n- 二",
			position: { x: 0, y: -200 },
		});
		const after = withNotes({ id: "s2", text: "已知问题", color: "blue" });
		const diff = diffDocuments(before, after);
		expect(diff).not.toHaveProperty("stickyNotes");
		expect(isEmptyDiff(diff)).toBe(true);
		expect(isEmptyDiff(diffDocuments(before, base))).toBe(true);
		// 别的差别照常列出来。
		const renamed = { ...after, default_agent: "agent-b" };
		expect(diffDocuments(before, renamed).settings).toEqual([
			{ path: "default_agent", before: "agent-a", after: "agent-b" },
		]);
	});

	it("已移除种类的节点（ADR 0028）：配置的差别照常列出来，只差它们的配置也不是空差异", () => {
		const withRemoved = (text: string) => ({
			...base,
			nodes: [
				...base.nodes,
				{
					id: "bot",
					kind: "feishu_notify",
					display_name: "通知群",
					bot: "ops",
					text,
					position: { x: 840, y: 0 },
				},
			],
			edges: [...base.edges, { from: "notify", to: "bot", kind: "chain" }],
		});
		const diff = diffDocuments(withRemoved("压测开始"), withRemoved("压测结束"));
		expect(diff.nodes.added).toEqual([]);
		expect(diff.nodes.removed).toEqual([]);
		expect(diff.nodes.changed).toEqual([
			{
				id: "bot",
				kind: "feishu_notify",
				display_name: "通知群",
				changes: [{ path: "text", before: "压测开始", after: "压测结束" }],
			},
		]);
		expect(isEmptyDiff(diff)).toBe(false);
		expect(isEmptyDiff(diffDocuments(withRemoved("压测开始"), withRemoved("压测开始")))).toBe(true);
	});

	it("节点带着显示名称（新增、删除、改动的都带，改动的取修改后的）；没有显示名称、只有空白或就是节点 ID 时不带", () => {
		const doc = (nodes: Array<{ id: string; kind: string } & Record<string, unknown>>) => ({
			...base,
			nodes: [...base.nodes, ...nodes],
		});
		const pkg = (id: string, display_name?: string) => ({
			id,
			kind: "package",
			package: "http",
			node: "check",
			inputs: { url: "x" },
			...(display_name === undefined ? {} : { display_name }),
		});
		const before = doc([
			pkg("gone", " 清理数据 "),
			pkg("plain"),
			pkg("blank", "  "),
			pkg("same", "same"),
		]);
		const after = doc([
			pkg("plain", "改了名字"),
			pkg("blank", "  "),
			pkg("same", "same"),
			pkg("fresh", "创建测试用户"),
			{ id: "spawn", kind: "async", params: {} },
			{ id: "sub", kind: "subflow_entry", name: "监控", params: [] },
			{ id: "old", kind: "subflow_entry", params: [] },
		]);
		const diff = diffDocuments(before, after);
		expect(diff.nodes.added).toEqual([
			{ id: "fresh", kind: "package", display_name: "创建测试用户" },
			{ id: "spawn", kind: "async" },
			{ id: "sub", kind: "subflow_entry", display_name: "监控" },
			{ id: "old", kind: "subflow_entry" },
		]);
		expect(diff.nodes.removed).toEqual([{ id: "gone", kind: "package", display_name: "清理数据" }]);
		expect(diff.nodes.changed).toEqual([
			{
				id: "plain",
				kind: "package",
				display_name: "改了名字",
				changes: [{ path: "display_name", before: undefined, after: "改了名字" }],
			},
		]);
	});
});

describe("入口参数按字段比较（#341）", () => {
	const doc = (params: unknown[]) => ({ nodes: [{ id: "entry", kind: "entry", params }] });

	it("只去掉了默认值：只写这一个字段，不把整条声明划掉再写一遍", () => {
		const token = { name: "token", type: "string", secret: true, description: "被测服务的密钥" };
		const changes = diffDocuments(doc([{ ...token, default: "******" }]), doc([token])).nodes
			.changed[0]?.changes;
		expect(changes).toEqual([{ path: "params.token.default", before: "******", after: undefined }]);
	});

	it("改了几个字段就各写一项；新增、删除的参数整条写", () => {
		const before = doc([
			{ name: "url", type: "string", required: true },
			{ name: "old", type: "number" },
		]);
		const after = doc([
			{ name: "url", type: "json", required: false, description: "地址" },
			{ name: "new", type: "boolean" },
		]);
		expect(diffDocuments(before, after).nodes.changed[0]?.changes).toEqual([
			{ path: "params.url.type", before: "string", after: "json" },
			{ path: "params.url.required", before: true, after: false },
			{ path: "params.url.description", before: undefined, after: "地址" },
			{
				path: "params.old",
				before: { name: "old", type: "number", required: false, secret: false },
				after: undefined,
			},
			{
				path: "params.new",
				before: undefined,
				after: { name: "new", type: "boolean", required: false, secret: false },
			},
		]);
	});
});

describe("每项变化带着字段种类（#714）：显示层按它选单行还是多行，不从路径或值的形状猜", () => {
	const doc = (
		input: Record<string, unknown>,
		packages: Record<string, string>,
		note?: string,
	) => ({
		default_agent: "agent-a",
		nodes: [
			{
				id: "entry",
				kind: "entry",
				params: [{ name: "url", type: "string", description: "地址" }],
			},
			{
				id: "check",
				kind: "package",
				package: "http",
				node: "check",
				inputs: input,
				display_name: note ? "检查2" : "检查",
				...(note === undefined ? {} : { note }),
				timeout: note ? 20 : 10,
			},
		],
		edges: [{ from: "entry", to: "check", kind: "chain" }],
		packages,
		annotations: [{ id: "box", title: note ? "框2" : "框", nodes: note ? ["check"] : [] }],
	});
	it("包名叫 note、输入值是带 name 和 type 的对象：按包的锁定版本、输入的值，不当成备注、入口参数声明", () => {
		const before = doc({ cfg: { name: "a", type: "x" } }, { note: "1.0.0" });
		const after = {
			...doc({ cfg: { name: "a", type: "y" } }, { note: "1.0.1" }, "第一行\n第二行"),
		};
		(after.nodes[0] as { params: unknown[] }).params = [
			{ name: "url", type: "string", description: "地址2" },
		];
		const diff = realDiff(before, after);
		expect(diff.settings).toEqual([
			{
				path: "packages.note",
				kind: "package_version",
				key: "note",
				before: "1.0.0",
				after: "1.0.1",
			},
		]);
		const kinds = (id: string) =>
			diff.nodes.changed
				.find((n) => n.id === id)
				?.changes.map(({ kind, key, item }) => ({ kind, key, item }));
		expect(kinds("entry")).toEqual([{ kind: "param_item", key: "url", item: "description" }]);
		expect(kinds("check")).toEqual(
			expect.arrayContaining([
				{ kind: "input", key: "cfg", item: undefined },
				{ kind: "name", key: undefined, item: undefined },
				{ kind: "text", key: undefined, item: undefined },
				{ kind: "seconds", key: undefined, item: undefined },
			]),
		);
		expect(diff.annotations.changed[0]?.changes.map((c) => c.kind)).toEqual(["name", "members"]);
	});
});

describe("和对象原型同名的键（toString、constructor）只在一侧：没有它的一侧是 undefined，算新增、删除", () => {
	const proto = ["toString", "constructor", "hasOwnProperty", "valueOf"];
	// 注释框上多出来的字段让那一侧通不过校验、不补默认值：默认值都写出来，差异里只有要看的那几项。
	const doc = (extra: boolean) => ({
		default_agent: "agent-a",
		nodes: [
			{
				id: "entry",
				kind: "entry",
				params: [
					{ name: "url", type: "string", required: false, secret: false },
					...(extra ? [{ name: "toString", type: "string", required: false, secret: false }] : []),
				],
			},
			// 已移除种类的节点保留原配置（ADR 0028），多出来的字段照常比较。
			{
				id: "wait",
				kind: "sleep",
				seconds: 5,
				...(extra ? { toString: "新字段", constructor: "另一个" } : {}),
			},
			{
				id: "check",
				kind: "package",
				package: "http",
				node: "check",
				always: false,
				inputs: { url: "a", ...(extra ? { constructor: "b", valueOf: 1 } : {}) },
			},
		],
		edges: [],
		packages: { http: "1.0.0", ...(extra ? { toString: "2.0.0" } : {}) },
		annotations: [
			{
				id: "box",
				title: "框",
				nodes: [],
				subflows: [],
				...(extra ? { hasOwnProperty: "x" } : {}),
			},
		],
	});
	const all = (diff: DocumentDiff): FieldChange[] => [
		...diff.settings,
		...diff.nodes.changed.flatMap((n) => n.changes),
		...diff.annotations.changed.flatMap((a) => a.changes),
	];
	const summary = (diff: DocumentDiff) =>
		all(diff).map(({ path, kind, before, after }) => ({ path, kind, before, after }));

	it("新增：改前没有这个键，before 是 undefined（不是原型上的函数）", () => {
		const changes = summary(realDiff(doc(false), doc(true)));
		expect(changes).toEqual(
			expect.arrayContaining([
				{ path: "packages.toString", kind: "package_version", before: undefined, after: "2.0.0" },
				{
					path: "params.toString",
					kind: "param",
					before: undefined,
					after: { name: "toString", type: "string", required: false, secret: false },
				},
				{ path: "inputs.constructor", kind: "input", before: undefined, after: "b" },
				{ path: "inputs.valueOf", kind: "input", before: undefined, after: 1 },
			]),
		);
		for (const change of all(realDiff(doc(false), doc(true)))) {
			expect(typeof change.before, change.path).not.toBe("function");
			expect(change.before, change.path).toBeUndefined();
		}
	});

	it("删除：改后没有这个键，after 是 undefined", () => {
		for (const change of all(realDiff(doc(true), doc(false)))) {
			expect(typeof change.after, change.path).not.toBe("function");
			expect(change.after, change.path).toBeUndefined();
			expect(change.before, change.path).not.toBeUndefined();
		}
		expect(all(realDiff(doc(true), doc(false))).map((c) => c.path)).toEqual(
			expect.arrayContaining(["packages.toString", "params.toString", "inputs.constructor"]),
		);
	});

	it("节点和注释框上多出来的字段：保留下来的照样算新增，种类是 other", () => {
		const changes = all(realDiff(doc(false), doc(true))).filter((c) => proto.includes(c.path));
		expect(changes.map((c) => c.path).sort()).toEqual([
			"constructor",
			"hasOwnProperty",
			"toString",
		]);
		for (const change of changes) {
			expect(change.kind).toBe("other");
			expect(change.before).toBeUndefined();
		}
		// 两侧相同时没有差异：只在一侧存在的键不会和原型上的函数比出「相同」或「不同」。
		expect(isEmptyDiff(realDiff(doc(true), doc(true)))).toBe(true);
		expect(isEmptyDiff(realDiff(doc(false), doc(false)))).toBe(true);
	});
});
