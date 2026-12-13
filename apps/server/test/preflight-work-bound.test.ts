// 预检和触发准入里按这次触发实际用的东西的几处（triggerInputs、预设的参数名单、值太大的检查、短叶子的警告）：
// 文档和预设变大时依然正常完成，结果不变。
import { ResolveBudget } from "@sfly/orchestration";
import { type ParamDeclaration, StoredOrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { planRun, type RunPlan } from "../src/engine/chain.js";
import { presetParamNames, withPresetSecrets } from "../src/presets/preset-view.js";
import type { KnownMeter } from "../src/runs/known-params.js";
import { secretLeafWarnings } from "../src/runs/secret-leaf-warnings.js";
import { type TriggerPreset, triggerInputs } from "../src/runs/secret-plan.js";
import { secretSizePreflight } from "../src/runs/secret-size-preflight.js";
import { echo, type Node, orchestration, param, spawn } from "./support/chains.js";

function planOf(chains: Node[][], dispatch: Array<[string, string]>): RunPlan {
	const planned = planRun(StoredOrchestrationDocument.parse(orchestration(chains, dispatch)));
	if ("errors" in planned) throw new Error(planned.errors.join("；"));
	return planned;
}

const entryOf = (params: Array<Record<string, unknown>> = []): Node => ({
	id: "entry",
	kind: "entry",
	params,
});
const subOf = (id: string, params: Array<Record<string, unknown>>): Node => ({
	id,
	kind: "subflow_entry",
	name: id,
	params,
});

/** 读一个数组里的元素时记一次。 */
function counted<T>(array: T[], counter: { reads: number }): T[] {
	return new Proxy(array, {
		get(target, key, receiver) {
			if (typeof key === "string" && /^\d+$/.test(key)) counter.reads++;
			return Reflect.get(target, key, receiver);
		},
	});
}

function countParams(plan: RunPlan, chainId: string, counter: { reads: number }): void {
	const chain = chainId === plan.main.entry.id ? plan.main : plan.chains.get(chainId);
	if (!chain) throw new Error(chainId);
	(chain.entry as { params: ParamDeclaration[] }).params = counted(chain.entry.params, counter);
}

const names = (count: number, prefix = "p") =>
	Array.from({ length: count }, (_, i) => `${prefix}${i}`);

describe("触发用的预设", () => {
	const rows = (presets: number) =>
		Array.from({ length: presets }, (_, i) => ({
			id: `preset-${i}`,
			name: `preset-${i}`,
			values: { p1: `v${i}` },
			secretRefs: { p0: "token" },
		}));
	const mainWith = (count: number) =>
		planOf(
			[[entryOf(names(count).map((name, i) => param(name, { secret: i % 2 === 0 }))), echo("end")]],
			[],
		);

	it("预设变多：结果不变", () => {
		const reads = (presets: number) => {
			const plan = mainWith(400);
			const counter = { reads: 0 };
			countParams(plan, "entry", counter);
			triggerInputs(plan, rows(presets), new Map([["token", "t"]]));
			return counter.reads;
		};
		expect(reads(40)).toBe(reads(0));
		expect(reads(0)).toBeLessThanOrEqual(3 * 400);
	});

	it("预设引用的参数标成 secret：名字变多，结果不变", () => {
		const reads = (refs: number) => {
			const plan = mainWith(500);
			const counter = { reads: 0 };
			countParams(plan, "entry", counter);
			// 都是声明里没有的名字：没有要标的参数，原计划原样。
			expect(withPresetSecrets(plan, new Set(names(refs, "z")))).toBe(plan);
			return counter.reads;
		};
		expect(reads(500)).toBeLessThanOrEqual(2 * 500);
		expect(reads(500)).toBe(reads(250));
	});

	it("预设的参数名单：名字变多，结果不变，次序和以前一样", () => {
		const reads = (values: number) => {
			const counter = { reads: 0 };
			const declarations = counted(
				names(500).map((name) => param(name)) as ParamDeclaration[],
				counter,
			);
			const listed = presetParamNames(
				{
					values: Object.fromEntries(names(values, "z").map((name) => [name, 1])),
					secretRefs: { p3: "token" },
				},
				declarations,
			);
			expect(listed.slice(0, 1)).toEqual(["p3"]);
			expect(listed).toHaveLength(values + 1);
			return counter.reads;
		};
		expect(reads(500)).toBe(reads(250));
		expect(reads(500)).toBeLessThanOrEqual(3 * 500);
	});

	it("预设引用了普通参数：标成 secret，其余不动", () => {
		const plan = mainWith(4);
		const marked = withPresetSecrets(plan, new Set(["p1"]));
		expect(marked.main.entry.params.map((d) => d.secret === true)).toEqual([
			true,
			true,
			true,
			false,
		]);
	});
});

describe("值太大的检查（预检）", () => {
	function layered(layers: number): RunPlan {
		const chains: Node[][] = [
			[
				entryOf([param("k", { secret: true, default: "dv" })]),
				spawn("go", { k: "${{ params.k }}" }),
				echo("end"),
			],
		];
		const dispatch: Array<[string, string]> = [["go", "s1"]];
		for (let i = 1; i <= layers; i++) {
			const last = i === layers;
			chains.push([
				subOf(`s${i}`, [param("k", { secret: true })]),
				...(last
					? []
					: [spawn(`a${i}`, { k: "${{ params.k }}" }), spawn(`b${i}`, { k: "${{ params.k }}" })]),
				echo(`p${i}`),
			]);
			if (!last) dispatch.push([`a${i}`, `s${i + 1}`], [`b${i}`, `s${i + 1}`]);
		}
		return planOf(chains, dispatch);
	}
	const preset = (i: number): TriggerPreset => ({
		id: `preset-${i}`,
		name: `preset-${i}`,
		stored: { values: {}, secretRefs: {} },
		problems: [],
		values: { k: `value-${i}` },
		secrets: new Set(),
		missing: [],
	});
	const run = async (plan: RunPlan, presets: number) => {
		const meter: KnownMeter = { visits: 0 };
		await secretSizePreflight(
			{ plan, presets: Array.from({ length: presets }, (_, i) => preset(i)), meter },
			new ResolveBudget(10_000_000),
		);
		return meter.visits;
	};

	it("文档变大，检查依然正常完成", async () => {
		expect((await run(layered(16), 3)) / (await run(layered(8), 3))).toBeLessThan(5);
	});

	it("预设变多，检查依然正常完成；预设很多时只看前面一部分", async () => {
		const plan = layered(6);
		const none = await run(plan, 0);
		expect((await run(plan, 20)) / (await run(plan, 10))).toBeLessThan(3);
		expect(await run(plan, 500)).toBeLessThanOrEqual((none / 2) * (2 + 64));
	});

	it("算完每个预设让出一次事件循环：别的定时任务插得进来（#737）", async () => {
		const presets = 5;
		let ticks = 0;
		let running = true;
		const spin = (): void => {
			setImmediate(() => {
				if (!running) return;
				ticks++;
				spin();
			});
		};
		spin();
		await run(layered(1), presets);
		running = false;
		// 不让出的话整个检查在一次 tick 里算完，一个回调也轮不到
		expect(ticks).toBeGreaterThanOrEqual(presets);
	});
});

describe("短叶子的警告", () => {
	const countedValue = (leaves: number, counter: { reads: number }) =>
		counted(
			Array.from({ length: leaves }, () => "ab"),
			counter,
		);
	const withDefault = (value: unknown) =>
		planOf([[entryOf([param("k", { secret: true, default: value })]), echo("end")]], []);

	it("值变大，一个参数一条警告", () => {
		const reads = (leaves: number) => {
			const counter = { reads: 0 };
			const warnings = secretLeafWarnings({
				plan: withDefault(countedValue(leaves, counter)),
				presets: [],
			});
			expect(warnings).toHaveLength(1);
			return counter.reads;
		};
		expect(reads(2000) / reads(1000)).toBeLessThan(3);
	});

	it("很大的值也能数出来", () => {
		let value: unknown = "ab";
		for (let i = 0; i < 100_000; i++) value = [value];
		expect(secretLeafWarnings({ plan: withDefault(value), presets: [] })).toHaveLength(1);
	});

	it("预设变多，警告相应增加（每个预设里的每个参数一条）", () => {
		const plan = withDefault("plain");
		const presets = (count: number): TriggerPreset[] =>
			Array.from({ length: count }, (_, i) => ({
				id: `p${i}`,
				name: `n${i}`,
				stored: { values: {}, secretRefs: {} },
				problems: [],
				values: { k: ["ab", "cd"] },
				secrets: new Set(["k"]),
				missing: [],
			}));
		expect(secretLeafWarnings({ plan, presets: presets(100) })).toHaveLength(100);
		expect(secretLeafWarnings({ plan, presets: presets(200) })).toHaveLength(200);
	});
});
