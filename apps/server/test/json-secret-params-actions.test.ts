// json secret 参数在动作和预检里的打码（#479，docs/SEMANTICS.md §2.1 规则 4、5、6）：
// 动作的名称、字段、失败原因、动作摘要和此刻在做的动作；预检时短叶子给警告、不写出值。
// 读取侧（运行视图、列表、事件流、日志、仪表盘）在 json-secret-params.test.ts；
// 节点打印的文本（数字写法、任务文件、很大的值）在 json-secret-params-texts.test.ts（#1026）。
import { runsApi } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	chainScenario,
	LEAKS,
	MASK,
	NUMBER_LEAF,
	OPTS,
	parsedRun,
	withPlane,
} from "./support/json-secret-params-harness.js";
import { createRefPresetOk } from "./support/presets.js";
import { pythonJson } from "./support/secret-forms.js";

describe("值是对象或数组的 json 类型 secret 参数", () => {
	it("规则 4、6：动作的名称、字段、失败原因，动作摘要和此刻在做的动作里，对象里的值也打码", async () => {
		await withPlane(async ({ api, agent }) => {
			const T0 = Date.parse("2026-01-01T00:00:00.000Z");
			const id = await api.orchestrationWith(
				chainScenario([{ name: "cfg", type: "json", secret: true }]),
			);
			const runId = await api.triggerOk(id, { cfg: OPTS });
			const a = await agent.nextAssign();
			const dumped = pythonJson(a.inputs.cfg);
			const reason = `bad test-leaf-three ${dumped}`;
			agent.actions(a, [
				agent.actionStart(1, "load test-leaf-one", T0 + 1_000, {
					fields: { path: "/x/test-leaf-two", port: `p ${NUMBER_LEAF}` },
				}),
				agent.actionStart(2, "child", T0 + 2_000, { parent: 1, fields: { cfg: dumped } }),
				agent.actionEnd(2, "failed", T0 + 3_000, { reason, fields: { note: "test-leaf-one" } }),
			]);
			const running = {
				id: 1,
				parent: null,
				depth: 0,
				name: "load test-leaf-one",
				fields: { path: "/x/test-leaf-two" },
				...agent.stamp(T0 + 1_000),
			};
			const end = agent.stamp(T0 + 3_000);
			const child = {
				id: 2,
				parent: 1,
				depth: 1,
				name: "child",
				fields: { cfg: dumped },
				...agent.stamp(T0 + 2_000),
				end_ts: end.ts,
				end_mono: end.mono,
				result: "failed" as const,
				reason,
			};
			agent.actionSummary(a, {
				total: 2,
				reported: 2,
				names: [
					{
						name: "load test-leaf-one",
						total: 1,
						failed: 0,
						reported: 1,
						capped_ts: null,
						capped_mono: null,
					},
					{ name: "child", total: 1, failed: 1, reported: 1, capped_ts: null, capped_mono: null },
				],
				running: [running],
				recent: [child],
				recent_failed: [child],
			});
			await agent.sync();

			// 明细：名称、字段（键和值）、失败原因。
			const page = await api.getJson<{
				actions: Array<{
					id: number;
					name: string;
					fields: Record<string, string>;
					reason?: string | null;
				}>;
			}>(`/tasks/${a.taskId}/actions`);
			const byId = new Map(page.actions.map((d) => [d.id, d]));
			expect(byId.get(1)).toMatchObject({
				name: `load ${MASK}`,
				fields: { path: `/x/${MASK}`, port: `p ${MASK}` },
			});
			expect(byId.get(2)).toMatchObject({
				name: "child",
				fields: { cfg: MASK, note: MASK },
				reason: `bad ${MASK} ${MASK}`,
			});
			// 摘要：名称计数、正在做的、最近结束的、最近失败的。
			const summary = await api.getJson<{
				names: Array<{ name: string }>;
				running: Array<{ name: string; fields: Record<string, string> }>;
				recent: Array<{ fields: Record<string, string>; reason: string | null }>;
				recent_failed: Array<{ reason: string | null }>;
			}>(`/tasks/${a.taskId}/actions/summary`);
			expect(summary.names.map((n) => n.name)).toEqual([`load ${MASK}`, "child"]);
			expect(summary.running[0]).toMatchObject({
				name: `load ${MASK}`,
				fields: { path: `/x/${MASK}` },
			});
			expect(summary.recent[0]).toMatchObject({
				fields: { cfg: MASK },
				reason: `bad ${MASK} ${MASK}`,
			});
			expect(summary.recent_failed[0]?.reason).toBe(`bad ${MASK} ${MASK}`);
			// 运行视图里执行中的任务此刻在做的动作。
			const run = await parsedRun(api, runId);
			expect(run.chains[0]?.nodes[1]?.attempts[0]?.current_action?.name).toBe(`load ${MASK}`);
			for (const [what, body] of [
				["明细", JSON.stringify(page)],
				["摘要", JSON.stringify(summary)],
				["运行视图", JSON.stringify(run)],
			] as const) {
				for (const leak of LEAKS) expect(body, `${what}：不能出现 ${leak}`).not.toContain(leak);
			}
		});
	}, 60_000);

	it("规则 5：预检时，值为对象的 secret 参数里有短于 4 个字符的字符串或数字叶子：给一条警告，写明是哪个参数（入口节点还是子流程入口节点）、有几个，不写出值", async () => {
		await withPlane(async ({ api }) => {
			const main = chainScenario([
				{ name: "cfg", type: "json", secret: true, secret_ref: "def-cfg" },
				{ name: "fine", type: "json", secret: true, secret_ref: "def-fine" },
				// 不是对象的 secret 参数，再短也按值打码，没有警告；没有声明 secret 的对象参数也没有。
				{ name: "token", type: "string", secret: true, secret_ref: "def-token" },
				{ name: "plain", type: "json", default: { a: "x" } },
			]);
			// 默认值引用的密钥：预检按密钥的值检查，版本里只有密钥名。
			await api.setSecret("def-cfg", {
				env: "test-env-value",
				region: "a",
				n: 1,
				big: 123456,
				off: false,
			});
			await api.setSecret("def-fine", { env: "test-env-value" });
			await api.setSecret("def-token", "ab");
			await api.setSecret("def-deep", { k: "v", w: "test-wide-value" });
			// 子流程入口节点上的 secret 参数同样检查，警告里写「子流程入口节点」，不写成「入口节点」。
			const id = await api.orchestrationWith({
				...main,
				nodes: [
					...main.nodes,
					{ id: "x", kind: "async", params: {} },
					{
						id: "sub",
						kind: "subflow_entry",
						name: "inner",
						params: [{ name: "deep", type: "json", secret: true, secret_ref: "def-deep" }],
					},
					{ id: "s1", kind: "package", package: "stub", node: "echo" },
				],
				edges: [
					...main.edges,
					{ from: "a", to: "x", kind: "chain" },
					{ from: "x", to: "sub", kind: "dispatch" },
					{ from: "sub", to: "s1", kind: "chain" },
				],
			});
			await createRefPresetOk(api, id, "预设一", {
				cfg: { x: "y", "long-one": "test-leaf-one" },
				fine: { env: "test-env-value" },
			});
			const preflight = runsApi.preflight.response.parse(
				await api.getJson(`/orchestrations/${id}/preflight`),
			);
			const short = preflight.warnings.filter((w) => w.code === "secret_short_leaf");
			expect(short.map((w) => w.message)).toEqual([
				"参数 cfg（入口节点 entry）是值为对象的 secret 参数，默认值里有 2 个短于 4 个字符的字符串或数字：它们单独出现在日志、输出里时不会被打码（整个对象被原样写出时才会）；要打码的短值请单独做成一个 secret 参数",
				"参数 deep（子流程入口节点 sub）是值为对象的 secret 参数，默认值里有 1 个短于 4 个字符的字符串或数字：它们单独出现在日志、输出里时不会被打码（整个对象被原样写出时才会）；要打码的短值请单独做成一个 secret 参数",
				"运行预设「预设一」里 secret 参数 cfg 的值有 1 个短于 4 个字符的字符串或数字：它们单独出现在日志、输出里时不会被打码（整个对象被原样写出时才会）；要打码的短值请单独做成一个 secret 参数",
			]);
			expect(short.map((w) => w.node_id)).toEqual(["entry", "sub", undefined]);
			// 警告里没有值：不论是长的叶子、短的叶子还是整个对象。
			const text = JSON.stringify(preflight.warnings);
			for (const value of [
				"test-env-value",
				"test-leaf-one",
				"test-wide-value",
				"123456",
				'"a"',
				'"y"',
			]) {
				expect(text, `警告里不能出现 ${value}`).not.toContain(value);
			}
		});
	}, 60_000);
});
