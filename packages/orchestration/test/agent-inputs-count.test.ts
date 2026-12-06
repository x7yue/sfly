import { describe, expect, it } from "vitest";
import {
	countAgentInputs,
	countReferencedAgents,
	MAX_AGENT_INPUTS,
	type NodeTypeIo,
} from "../src/index.js";

const agent = { type: "string", "x-sfly-type": "agent" };
const optionalAgent = { anyOf: [agent, { type: "null" }], default: null };

const io = (properties: Record<string, unknown>): NodeTypeIo["inputs"] => ({
	type: "object",
	properties: properties as NodeTypeIo["inputs"]["properties"],
});

const declarations = (count: number, prefix = "a"): Record<string, unknown> =>
	Object.fromEntries(Array.from({ length: count }, (_, i) => [`${prefix}${i}`, agent]));

const reads = (target: Record<string, unknown>) => {
	const state = { gets: 0 };
	const proxy = new Proxy(target, {
		get(t, key, receiver) {
			state.gets++;
			return Reflect.get(t, key, receiver);
		},
	});
	return { proxy, state };
};

describe("数「Agent」类型的输入", () => {
	it("数到的个数就是声明的个数；必填、可选（anyOf）的都算，别的类型不算", () => {
		const properties = {
			source: agent,
			backup: optionalAgent,
			dir: { type: "string" },
			bot: { type: "string", "x-sfly-type": "feishu_bot" },
		};
		expect(countAgentInputs(io(properties), 64)).toBe(2);
		expect(countAgentInputs(io({}), 64)).toBe(0);
	});

	it("正好在上限上不算超，多一个就超", () => {
		expect(countAgentInputs(io(declarations(MAX_AGENT_INPUTS)), MAX_AGENT_INPUTS)).toBe(
			MAX_AGENT_INPUTS,
		);
		expect(countAgentInputs(io(declarations(MAX_AGENT_INPUTS + 1)), MAX_AGENT_INPUTS)).toBe(
			MAX_AGENT_INPUTS + 1,
		);
	});

	it("数到上限加一就停：声明再多，读的声明也不超过上限加一个", () => {
		const { proxy, state } = reads(declarations(20000));
		expect(countAgentInputs(io(proxy), MAX_AGENT_INPUTS)).toBe(MAX_AGENT_INPUTS + 1);
		expect(state.gets).toBe(MAX_AGENT_INPUTS + 1);
	});

	it("别的类型的声明夹在中间：只数「Agent」类型的，超限的位置随之后移", () => {
		const mixed: Record<string, unknown> = {};
		for (let i = 0; i < MAX_AGENT_INPUTS + 1; i++) {
			mixed[`plain${i}`] = { type: "string" };
			mixed[`a${i}`] = agent;
		}
		const { proxy, state } = reads(mixed);
		expect(countAgentInputs(io(proxy), MAX_AGENT_INPUTS)).toBe(MAX_AGENT_INPUTS + 1);
		expect(state.gets).toBe(2 * (MAX_AGENT_INPUTS + 1));
	});

	it("原型链上的不算声明", () => {
		const inherited = Object.create(declarations(MAX_AGENT_INPUTS + 10)) as Record<string, unknown>;
		inherited.own = agent;
		expect(countAgentInputs(io(inherited), MAX_AGENT_INPUTS)).toBe(1);
	});
});

describe("数引用的 Agent", () => {
	const properties = {
		source: agent,
		backup: optionalAgent,
		dir: { type: "string" },
	};

	it("只数「Agent」类型的输入里不为空的字符串", () => {
		const inputs = { source: "a", backup: "b", dir: "c" };
		expect(countReferencedAgents(io(properties), inputs, 64)).toBe(2);
		expect(countReferencedAgents(io(properties), { source: "a", backup: null }, 64)).toBe(1);
		expect(countReferencedAgents(io(properties), { source: "", backup: 3 }, 64)).toBe(0);
		expect(countReferencedAgents(io(properties), { dir: "x", unknown: "y" }, 64)).toBe(0);
		expect(countReferencedAgents(io(properties), {}, 64)).toBe(0);
	});

	it("相同的值各数一次（去重在后面）", () => {
		expect(countReferencedAgents(io(properties), { source: "a", backup: "a" }, 64)).toBe(2);
	});

	it("数到上限加一就停：写的输入再多，读的也不超过上限加一个", () => {
		const { proxy, state } = reads(
			Object.fromEntries(Array.from({ length: 20000 }, (_, i) => [`a${i}`, "x"])),
		);
		expect(
			countReferencedAgents(io(declarations(20000)), proxy as Record<string, unknown>, 64),
		).toBe(MAX_AGENT_INPUTS + 1);
		expect(state.gets).toBe(MAX_AGENT_INPUTS + 1);
	});

	it("不遍历声明：声明的输入个数再多，工作量只随节点上写的输入走", () => {
		const hostile = new Proxy(declarations(20000), {
			ownKeys() {
				throw new Error("遍历了声明");
			},
		});
		expect(countReferencedAgents(io(hostile), { a1: "x", a2: "y" }, 64)).toBe(2);
	});

	it("原型链上的输入不算", () => {
		const inputs = Object.create({ source: "a" }) as Record<string, unknown>;
		expect(countReferencedAgents(io(properties), inputs, 64)).toBe(0);
	});
});
