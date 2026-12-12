import { describe, expect, it } from "vitest";
import { partsText, untrustedPartsPlain, untrustedPlain } from "#/lib/untrusted-text";
import { type CheckRow, type Preflight, preflightChecks as realChecks } from "./checks";

/** 标题和说明是分段的（#714）：这里的用例核对措辞，拼成原文比较。 */
const plainRow = ({ title, detail, ...rest }: CheckRow) => ({
	...rest,
	title: partsText(title),
	...(detail === undefined ? {} : { detail: partsText(detail) }),
});
const preflightChecks = (...args: Parameters<typeof realChecks>) => {
	const result = realChecks(...args);
	return { ...result, rows: result.rows.map(plainRow) };
};

const passed: Preflight = {
	version: 3,
	params: [],
	problems: [],
	warnings: [],
	packages: { "demo-checks": "1.2.0", stub: "0.1.0" },
	agents: [
		{ name: "agent-a", default: true, status: "online", preparing_since: null, disabled_at: null },
		{ name: "agent-b", default: false, status: "online", preparing_since: null, disabled_at: null },
	],
	presets: [],
};

const summary = (p: Preflight, local?: Parameters<typeof preflightChecks>[1]) =>
	preflightChecks(p, local).rows.map((r) => [r.key, r.state, r.title, r.detail]);

describe("触发前检查清单", () => {
	it("全部通过：结构与引用、包版本锁定、Agent 在线各一行", () => {
		const checks = preflightChecks(passed);
		expect(checks.blocked).toBe(false);
		expect(summary(passed)).toEqual([
			["structure", "ok", "结构与引用检查通过", undefined],
			["packages", "ok", "节点包版本已锁定", "demo-checks 1.2.0 · stub 0.1.0"],
			["agents", "ok", "引用的 Agent 都在线", "agent-a · agent-b"],
		]);
	});

	it("Agent 不在线只是提醒（任务会排队），不阻止触发", () => {
		const p: Preflight = {
			...passed,
			agents: [
				{
					name: "agent-a",
					default: true,
					status: "offline",
					preparing_since: null,
					disabled_at: null,
				},
				{
					name: "agent-b",
					default: false,
					status: "online",
					preparing_since: null,
					disabled_at: null,
				},
			],
		};
		expect(preflightChecks(p).blocked).toBe(false);
		expect(summary(p)[2]).toEqual([
			"agents",
			"warn",
			"agent-a 当前不在线",
			"任务会排队，Agent 上线后再执行",
		]);
	});

	it("Agent 在准备环境只是提醒（任务会等它准备好），不阻止触发；同时有不在线的 Agent 时两条都给", () => {
		const preparing: Preflight = {
			...passed,
			agents: [
				{
					name: "agent-a",
					default: true,
					status: "online",
					preparing_since: "2026-01-01T00:00:00Z",
					disabled_at: null,
				},
				{
					name: "agent-b",
					default: false,
					status: "online",
					preparing_since: null,
					disabled_at: null,
				},
			],
		};
		expect(preflightChecks(preparing).blocked).toBe(false);
		expect(summary(preparing).slice(2)).toEqual([
			["agents", "warn", "agent-a 正在准备环境", "任务会等它准备好再执行"],
		]);

		const both: Preflight = {
			...passed,
			agents: [
				{
					name: "agent-a",
					default: true,
					status: "online",
					preparing_since: "2026-01-01T00:00:00Z",
					disabled_at: null,
				},
				{
					name: "agent-b",
					default: false,
					status: "offline",
					preparing_since: null,
					disabled_at: null,
				},
			],
		};
		expect(preflightChecks(both).blocked).toBe(false);
		expect(summary(both).slice(2)).toEqual([
			["agents", "warn", "agent-b 当前不在线", "任务会排队，Agent 上线后再执行"],
			["agents", "warn", "agent-a 正在准备环境", "任务会等它准备好再执行"],
		]);
	});

	it("问题按类别归到对应的行，任何一行有问题都不能触发", () => {
		const p: Preflight = {
			...passed,
			problems: [
				{ code: "orphan_node", message: "节点 lonely 不在任何链上", node_id: "lonely" },
				{ code: "package_version_missing", message: "stub 0.1.0 不存在", node_id: "c" },
				{ code: "agent_not_registered", message: "Agent ghost 还没有注册过", node_id: "b" },
				{ code: "not_supported", message: "只支持一条主链" },
			],
			agents: [
				{
					name: "ghost",
					default: true,
					status: "unknown",
					preparing_since: null,
					disabled_at: null,
				},
			],
		};
		const checks = preflightChecks(p);
		expect(checks.blocked).toBe(true);
		expect(checks.rows.map((r) => [r.key, r.state, r.problems.map((x) => x.code)])).toEqual([
			["structure", "blocked", ["orphan_node", "not_supported"]],
			["packages", "blocked", ["package_version_missing"]],
			["agents", "blocked", ["agent_not_registered"]],
		]);
		expect(checks.rows.map((r) => r.title)).toEqual([
			"结构与引用有 2 个问题",
			"节点包版本有 1 个问题",
			"Agent 有 1 个问题",
		]);
	});

	it("「Agent」类型的输入选的 Agent 没有注册过时归到 Agent 一行，不能触发", () => {
		const p: Preflight = {
			...passed,
			problems: [
				{
					code: "agent_input_not_registered",
					message: "节点 c 的输入 source 选择的 Agent ghost 还没有注册过",
					node_id: "c",
				},
			],
		};
		const checks = preflightChecks(p);
		expect(checks.blocked).toBe(true);
		expect(checks.rows.find((r) => r.key === "agents")?.problems.map((x) => x.node_id)).toEqual([
			"c",
		]);
	});

	it("节点派发到的 Agent 被停用时归到 Agent 一行，不能触发", () => {
		const p: Preflight = {
			...passed,
			problems: [
				{
					code: "agent_disabled",
					message: "节点 b 派发到的 Agent agent-b 已被停用：让项目管理员恢复它",
					node_id: "b",
				},
			],
		};
		const checks = preflightChecks(p);
		expect(checks.blocked).toBe(true);
		expect(checks.rows.find((r) => r.key === "agents")?.problems.map((x) => x.node_id)).toEqual([
			"b",
		]);
	});

	it("控制面版本（即 Agent 执行时的版本）不满足节点包需要的 SDK 版本时归到 Agent 一行，不能触发", () => {
		const p: Preflight = {
			...passed,
			problems: [
				{
					code: "sdk_version_unsatisfied",
					message:
						"节点 a：节点包 sfly-std@0.2.0 需要 SDK >=0.0.5，控制面的版本是 0.0.4：Agent 会先自更新到控制面的版本再执行任务，请升级控制面",
					node_id: "a",
				},
			],
		};
		const checks = preflightChecks(p);
		expect(checks.blocked).toBe(true);
		expect(checks.rows.find((r) => r.state === "blocked")?.key).toBe("agents");
	});

	it("Agent 版本不满足节点包需要的 Agent 版本时归到 Agent 一行，不能触发", () => {
		const p: Preflight = {
			...passed,
			problems: [
				{
					code: "agent_version_unsatisfied",
					message:
						"节点 c：节点包 logs@1.0.0 需要 Agent >=0.2.0，参数 source 选的 Agent a-01 的版本是 0.1.3：请升级 Agent a-01",
					node_id: "c",
				},
			],
		};
		const checks = preflightChecks(p);
		expect(checks.blocked).toBe(true);
		expect(checks.rows.map((r) => [r.key, r.state])).toEqual([
			["structure", "ok"],
			["packages", "ok"],
			["agents", "blocked"],
		]);
		expect(checks.rows.find((r) => r.key === "agents")?.problems.map((x) => x.node_id)).toEqual([
			"c",
		]);
	});

	it("节点派发到的 Agent 上同一个节点包的另一个版本正在执行：列在 Agent 那一行，阻断触发", () => {
		const p: Preflight = {
			...passed,
			problems: [
				{
					code: "package_version_in_use",
					message:
						"节点 a 用的是 pkg@1.1，但它派发到的 Agent a-01 上正在执行 pkg@1.0（场景「长跑」的运行 /runs/r1，已经跑了 12 分钟）：同一台 Agent 上一个节点包只能装一个版本，装上 1.1 会换掉正在执行的代码。等那次运行结束再触发，或者把这个节点换到另一台 Agent",
					node_id: "a",
				},
			],
		};
		const checks = preflightChecks(p);
		expect(checks.blocked).toBe(true);
		expect(checks.rows.map((r) => [r.key, r.state])).toEqual([
			["structure", "ok"],
			["packages", "ok"],
			["agents", "blocked"],
		]);
	});

	it("场景还没有版本或已归档时只列出这一条原因", () => {
		const p: Preflight = {
			version: 0,
			params: [],
			problems: [{ code: "no_version", message: "场景还没有保存过版本" }],
			warnings: [],
			packages: {},
			agents: [],
			presets: [],
		};
		expect(summary(p)).toEqual([["version", "blocked", "场景还没有保存过版本", undefined]]);
		// 不是从画布打开时带去画布保存的链接；从画布打开（有 baseVersion）时不带（#1087）。
		expect(preflightChecks(p).rows[0]?.openEditor).toBe(true);
		expect(preflightChecks(p, { baseVersion: 0 }).rows[0]?.openEditor).toBeUndefined();
		const archived: Preflight = {
			...p,
			version: 3,
			problems: [{ code: "archived", message: "场景已归档" }],
		};
		expect(preflightChecks(archived).rows[0]?.openEditor).toBeUndefined();
	});

	it("画布上有未保存的修改或显示的不是最新版本时，额外列出版本一行", () => {
		const checks = preflightChecks(passed, { dirty: true, baseVersion: 2 });
		expect(checks.blocked).toBe(true);
		expect(checks.rows[0]).toMatchObject({
			key: "version",
			state: "blocked",
			title: "触发只会运行已保存的最新版本",
		});
		expect(checks.rows[0]?.problems.map((p) => p.code)).toEqual(["unsaved_draft", "stale_version"]);
		expect(checks.rows).toHaveLength(4);
	});

	it("没有用到节点包、没有引用 Agent 时也说明", () => {
		const p: Preflight = { ...passed, packages: {}, agents: [] };
		expect(summary(p).slice(1)).toEqual([
			["packages", "ok", "没有用到节点包", undefined],
			["agents", "ok", "没有引用 Agent", undefined],
		]);
	});

	it("开发版本没有加载归到节点包版本一行（原来写「节点包版本已锁定」的那一行），不能触发", () => {
		const message =
			"节点 a 用的是开发版本 demo@dev，但它派发到的 Agent agent-b 没有加载：在 agent-b 所在的机器上、节点包源码目录下运行 sfly dev 加载它，或者把这个节点的 Agent 改成已经加载它的 agent-a";
		const p: Preflight = {
			...passed,
			packages: { demo: "dev" },
			problems: [{ code: "dev_package_not_loaded", message, node_id: "a" }],
		};
		const checks = preflightChecks(p);
		expect(checks.blocked).toBe(true);
		expect(checks.rows.map((r) => [r.key, r.state, r.title])).toEqual([
			["structure", "ok", "结构与引用检查通过"],
			["packages", "blocked", "节点包版本有 1 个问题"],
			["agents", "ok", "引用的 Agent 都在线"],
		]);
		expect(checks.rows[1]?.problems).toEqual([
			{ code: "dev_package_not_loaded", message, node_id: "a" },
		]);
	});

	it("预检的警告列在最后一行，只提醒，不阻止触发；没有警告时没有这一行", () => {
		const warning = {
			code: "subflow_param_not_passed",
			message:
				"节点 spawn 没有给子流程 汇报（sub） 的参数 host 传值，子流程里的节点 clean 用到了它",
			node_id: "spawn",
		};
		const p: Preflight = { ...passed, warnings: [warning] };
		const checks = preflightChecks(p);
		expect(checks.blocked).toBe(false);
		expect(checks.rows.map((r) => [r.key, r.state])).toEqual([
			["structure", "ok"],
			["packages", "ok"],
			["agents", "ok"],
			["warnings", "warn"],
		]);
		expect(checks.rows.at(-1)).toMatchObject({
			title: "有 1 处配置值得留意，不阻止触发",
			problems: [warning],
		});
		expect(preflightChecks(passed).rows.some((r) => r.key === "warnings")).toBe(false);
	});

	it("警告和阻断项同时有时，警告仍列在最后，触发仍被阻断", () => {
		const p: Preflight = {
			...passed,
			problems: [{ code: "orphan_node", message: "节点 lonely 不在任何链上", node_id: "lonely" }],
			warnings: [{ code: "subflow_param_not_passed", message: "x", node_id: "spawn" }],
		};
		const checks = preflightChecks(p);
		expect(checks.blocked).toBe(true);
		expect(checks.rows.map((r) => r.key)).toEqual(["structure", "packages", "agents", "warnings"]);
	});

	describe("secret 参数的值合计太大（secret_params_too_large）：单独一行，按当前的选择显示", () => {
		const defaults = {
			code: "secret_params_too_large",
			message: "场景里 secret 参数的默认值太多或太长，照默认值触发会被拒绝",
			origin: { kind: "defaults" as const, preset_ids: ["p2"] },
		};
		const forPreset = (id: string) => ({
			code: "secret_params_too_large",
			message: `运行预设 ${id} 的值太多或太长，用它触发会被拒绝`,
			origin: { kind: "preset" as const, preset_id: id },
		});
		const preset = (id: string, name: string): Preflight["presets"][number] =>
			({
				id,
				name,
				status: "ok",
				problems: [],
				params: [],
			}) as unknown as Preflight["presets"][number];
		const withWarnings = (warnings: Preflight["warnings"]): Preflight => ({
			...passed,
			warnings,
			presets: [preset("p1", "大的"), preset("p2", "同默认值"), preset("p3", "小的")],
		});

		it("没选预设：只显示默认值的那一条，单独一行，标题写明后果；不在「不阻止触发」那一组里，也不阻止提交", () => {
			const p = withWarnings([defaults, forPreset("p1")]);
			const checks = preflightChecks(p, {}, { presetId: null });
			expect(checks.blocked).toBe(false);
			expect(checks.rows.map((r) => [r.key, r.state, r.title])).toEqual([
				["structure", "ok", "结构与引用检查通过"],
				["packages", "ok", "节点包版本已锁定"],
				["agents", "ok", "引用的 Agent 都在线"],
				["secret-size", "warn", "照默认值触发会被拒绝：secret 参数的默认值太多或太长"],
			]);
			expect(checks.rows.at(-1)?.problems).toEqual([defaults]);
		});

		it("预设的名称在自己的边界上处理：开头的零宽连接符跟在固定的「后面也写出来；先拼成整句再处理会漏掉", () => {
			const ZWJ = String.fromCodePoint(0x200d);
			const p = {
				...withWarnings([defaults, forPreset("p1")]),
				presets: [preset("p1", `${ZWJ}大的`)],
			};
			const [row] = realChecks(p, {}, { presetId: "p1" }).rows.filter(
				(r) => r.key === "secret-size",
			);
			expect(row && untrustedPartsPlain(row.title)).toBe(
				"用运行预设「⟨U+200D⟩大的」触发会被拒绝：secret 参数的值太多或太长",
			);
			// 整句处理时，「 后面的零宽连接符是合法的连接符，不写出来。
			expect(row && untrustedPlain(partsText(row.title))).toContain(`「${ZWJ}大的」`);
		});

		it("Agent 的名称、锁定的包名各自是一段：开头的零宽连接符跟在「、」「 · 」后面也写出来", () => {
			const ZWJ = String.fromCodePoint(0x200d);
			const offline = {
				...passed,
				agents: [
					{ name: "a", status: "offline", preparing_since: null },
					{ name: `${ZWJ}b`, status: "offline", preparing_since: null },
				],
				packages: { "demo-checks": "1.0.0", [`${ZWJ}pkg`]: "2.0.0" },
			} as unknown as Preflight;
			const rows = realChecks(offline).rows;
			const agents = rows.find((r) => r.key === "agents");
			expect(agents && untrustedPartsPlain(agents.title)).toBe("a、⟨U+200D⟩b 当前不在线");
			const packages = rows.find((r) => r.key === "packages");
			expect(packages?.detail && untrustedPartsPlain(packages.detail)).toContain(
				"⟨U+200D⟩pkg 2.0.0",
			);
		});

		it("选了超限的预设：显示这个预设的那一条（带预设的名称），默认值的和别的预设的都不显示", () => {
			const p = withWarnings([defaults, forPreset("p1")]);
			const checks = preflightChecks(p, {}, { presetId: "p1" });
			expect(checks.rows.at(-1)).toMatchObject({
				key: "secret-size",
				state: "warn",
				title: "用运行预设「大的」触发会被拒绝：secret 参数的值太多或太长",
				problems: [forPreset("p1")],
			});
			expect(checks.rows.filter((r) => r.key === "secret-size")).toHaveLength(1);
		});

		it("选了不超限的预设（它把 secret 值改成了小的）：没有这一行（默认值超限也不显示：用的不是默认值）；没有别的警告时也没有「值得留意」那一行", () => {
			const p = withWarnings([defaults, forPreset("p1")]);
			const checks = preflightChecks(p, {}, { presetId: "p3" });
			expect(checks.rows.map((r) => r.key)).toEqual(["structure", "packages", "agents"]);
		});

		it("选了没有改 secret 值的预设（默认值那条的 preset_ids 里有它）：用的也是默认值，显示默认值的那一条，标题写明这一点", () => {
			const p = withWarnings([defaults, forPreset("p1")]);
			const checks = preflightChecks(p, {}, { presetId: "p2" });
			expect(checks.rows.at(-1)).toMatchObject({
				key: "secret-size",
				state: "warn",
				title: "用运行预设「同默认值」触发会被拒绝：它没有改 secret 参数，用的是太多或太长的默认值",
				problems: [defaults],
			});
		});

		it("别的警告照旧在「值得留意」那一组，不把这一条算进去", () => {
			const other = { code: "subflow_param_not_passed", message: "x", node_id: "spawn" };
			const checks = preflightChecks(withWarnings([defaults, other]), {}, { presetId: null });
			expect(checks.rows.map((r) => r.key)).toEqual([
				"structure",
				"packages",
				"agents",
				"secret-size",
				"warnings",
			]);
			expect(checks.rows.at(-1)).toMatchObject({
				title: "有 1 处配置值得留意，不阻止触发",
				problems: [other],
			});
		});

		it("触发时改不了的值超限（阻断项，带节点，要改场景）：单独一行，不通过，阻止提交，选什么都一样；这时不再另列默认值、预设的警告", () => {
			const fixed = {
				code: "secret_params_too_large",
				message: "场景里写死的 secret 值太多或太长，触发时给什么都改不了",
				node_id: "sub",
			};
			const p: Preflight = { ...withWarnings([defaults, forPreset("p1")]), problems: [fixed] };
			for (const presetId of [null, "p1", "p2"]) {
				const checks = preflightChecks(p, {}, { presetId });
				expect(checks.blocked).toBe(true);
				expect(checks.rows.map((r) => [r.key, r.state])).toEqual([
					["structure", "ok"],
					["packages", "ok"],
					["agents", "ok"],
					["secret-size", "blocked"],
				]);
				expect(checks.rows.at(-1)).toMatchObject({
					title: "secret 参数的值太多或太长，怎么触发都会被拒绝（要改场景）",
					problems: [fixed],
				});
			}
		});
	});
});
