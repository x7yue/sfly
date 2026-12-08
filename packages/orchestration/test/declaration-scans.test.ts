import { describe, expect, it } from "vitest";
import {
	inputWarnings,
	MAX_AGENT_INPUTS,
	type NodeTypeIo,
	type PackageCatalog,
	packageKey,
	referencedAgents,
} from "../src/index.js";
import { namesInInputs } from "../src/input-types.js";

// 文档和节点类型的声明都变大时，输入检查依然正常完成，结果不变。

type Json = Record<string, unknown>;
const agent = { type: "string", "x-sfly-type": "agent" };
const runState = { type: "string", "x-sfly-type": "run_state" };
const plain = { type: "string" };

interface Meter {
	reads: number;
}

/** 数这个对象（数组）被读了多少次。 */
function counted<T extends object>(target: T, meter: Meter): T {
	return new Proxy(target, {
		get(t, key, receiver) {
			meter.reads++;
			return Reflect.get(t, key, receiver);
		},
		has(t, key) {
			meter.reads++;
			return Reflect.has(t, key);
		},
		ownKeys(t) {
			meter.reads++;
			return Reflect.ownKeys(t);
		},
		getOwnPropertyDescriptor(t, key) {
			meter.reads++;
			return Reflect.getOwnPropertyDescriptor(t, key);
		},
	});
}

const ratio = (small: number, large: number) => large / Math.max(small, 1);

function typeOf(
	meter: Meter,
	properties: Record<string, unknown>,
	extra: { required?: string[]; order?: string[] } = {},
): NodeTypeIo {
	return {
		name: "fetch",
		inputs: {
			type: "object",
			properties: counted(properties, meter),
			...(extra.required ? { required: counted(extra.required, meter) } : {}),
			...(extra.order ? { order: counted(extra.order, meter) } : {}),
		},
		outputs: { type: "object", properties: {} },
	} as NodeTypeIo;
}

const catalogOf = (type: NodeTypeIo): PackageCatalog =>
	new Map([[packageKey("demo", "1.0.0"), [type]]]);

function documentOf(count: number, inputsOf: (i: number) => Record<string, unknown>) {
	const nodes: Json[] = [{ id: "entry", kind: "entry" }];
	const edges: Json[] = [];
	let previous = "entry";
	for (let i = 0; i < count; i++) {
		const id = `n${i}`;
		nodes.push({ id, kind: "package", package: "demo", node: "fetch", inputs: inputsOf(i) });
		edges.push({ from: previous, to: id, kind: "chain" });
		previous = id;
	}
	return { default_agent: "a", packages: { demo: "1.0.0" }, nodes, edges } as never;
}

describe("文档和声明都变大：输入检查", () => {
	it("必填的输入里有「运行状态」类型的：缺的必填输入照样逐条列出", () => {
		const build = (k: number) => {
			const meter: Meter = { reads: 0 };
			const properties: Record<string, unknown> = {};
			const required: string[] = [];
			for (let i = 0; i < 100 * k; i++) {
				properties[`state${i}`] = runState;
				required.push(`state${i}`);
			}
			for (let i = 0; i < 30; i++) {
				properties[`need${i}`] = plain;
				required.push(`need${i}`);
			}
			const type = typeOf(meter, properties, { required });
			const warnings = inputWarnings(
				documentOf(20 * k, () => ({})),
				catalogOf(type),
			);
			return { warnings, reads: meter.reads, nodes: 20 * k };
		};
		const small = build(1);
		const large = build(4);
		// 列出的都是不属于「运行状态」类型的。
		expect(large.warnings).toHaveLength(large.nodes * 22);
		expect(large.warnings.every((w) => w.input.startsWith("need"))).toBe(true);
		expect(ratio(small.reads, large.reads)).toBeLessThan(5);
	});

	it("写了没有声明的输入：说明里写明声明的输入和一共几个", () => {
		const build = (k: number) => {
			const meter: Meter = { reads: 0 };
			const properties: Record<string, unknown> = {};
			for (let i = 0; i < 2000 * k; i++) properties[`p${String(i).padStart(6, "0")}`] = plain;
			const type = typeOf(meter, properties);
			const nodes = 10 * k;
			const doc = documentOf(nodes, () => {
				const inputs: Record<string, unknown> = {};
				for (let i = 0; i < 22; i++) inputs[`q${String(i).padStart(6, "0")}`] = "x";
				return counted(inputs, meter);
			});
			const warnings = inputWarnings(doc, catalogOf(type));
			return { warnings, reads: meter.reads };
		};
		const small = build(1);
		const large = build(4);
		expect(large.warnings).toHaveLength(40 * 22);
		// 每条说明还是写明了节点类型声明的输入（前面的几个）和一共几个。
		expect(large.warnings[0]?.message).toContain("等 8000 个");
		expect(ratio(small.reads, large.reads)).toBeLessThan(5);
	});

	it("一个节点上写了多个「Agent」类型的输入：结果按参数顺序排列", () => {
		const build = (k: number) => {
			const meter: Meter = { reads: 0 };
			const properties: Record<string, unknown> = { first: agent, second: agent };
			const order = ["second", "first"];
			for (let i = 0; i < 1000 * k; i++) {
				properties[`plain${i}`] = plain;
				order.push(`plain${i}`);
			}
			const io = typeOf(meter, properties, { order }).inputs;
			let found: { input: string; agent: string }[] = [];
			for (let i = 0; i < 20 * k; i++) found = referencedAgents(io, { first: "a", second: "b" });
			return { found, reads: meter.reads };
		};
		const small = build(1);
		const large = build(4);
		// 按参数顺序排：second 在前。
		expect(large.found).toEqual([
			{ input: "second", agent: "b" },
			{ input: "first", agent: "a" },
		]);
		expect(ratio(small.reads, large.reads)).toBeLessThan(5);
	});

	it("「Agent」类型的输入超过上限：结果按声明的先后排列", () => {
		const build = (k: number) => {
			const meter: Meter = { reads: 0 };
			const properties: Record<string, unknown> = {};
			for (let i = 0; i < MAX_AGENT_INPUTS + 6; i++) properties[`a${i}`] = agent;
			for (let i = 0; i < 1000 * k; i++) properties[`plain${i}`] = plain;
			const io = typeOf(meter, properties).inputs;
			let found: { input: string; agent: string }[] = [];
			for (let i = 0; i < 20 * k; i++)
				found = referencedAgents(io, { a69: "z", a3: "x", plain1: "no", a8: "y", a9: "" });
			return { found, reads: meter.reads };
		};
		const small = build(1);
		const large = build(4);
		// 按声明的先后；值是空串、不是「Agent」类型的不算。
		expect(large.found).toEqual([
			{ input: "a3", agent: "x" },
			{ input: "a8", agent: "y" },
			{ input: "a69", agent: "z" },
		]);
		expect(ratio(small.reads, large.reads)).toBeLessThan(5);
	});

	it("按类型找输入的名字：结果按参数顺序排列", () => {
		const build = (k: number) => {
			const properties: Record<string, unknown> = { later: agent, earlier: agent };
			const order = ["earlier", "later"];
			for (let i = 0; i < 200 * k; i++) {
				properties[`a${i}`] = agent;
				order.push(`a${i}`);
			}
			const io = typeOf({ reads: 0 }, properties, { order }).inputs;
			const original = Map.prototype.set;
			let sets = 0;
			Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
				sets++;
				return original.call(this, key, value);
			};
			let found: { input: string; name: string }[] = [];
			try {
				for (let i = 0; i < 50 * k; i++)
					found = namesInInputs(io, { later: "x", earlier: "y" }, "agent");
			} finally {
				Map.prototype.set = original;
			}
			return { found, sets };
		};
		const small = build(1);
		const large = build(4);
		expect(large.found).toEqual([
			{ input: "earlier", name: "y" },
			{ input: "later", name: "x" },
		]);
		expect(ratio(small.sets, large.sets)).toBeLessThan(5);
	});
});
