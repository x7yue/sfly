// 按模式打码（mask-shape）：形状的编法和按形状处理一个值，用手写的小模式逐项验证。
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { compileShape, maskByShape } from "../src/mask-shape.js";
import { Redactor } from "../src/redact.js";
import { PROTOCOL_PATHS, redactEvent } from "../src/redact-event.js";

const VALUE = "val-7f3a9c";
const UUID = "5b0f3b2e-8d4a-4c61-9a52-0f1e2d3c4b5a";

function masker(...values: string[]): Redactor {
	const redactor = new Redactor();
	redactor.add(values, { toExtension: false });
	return redactor;
}

/** 编译、处理一个值，返回结果和 `onFallback` 收到的位置。 */
function run(schema: unknown, value: unknown, protocol: string[] = [], ...values: string[]) {
	const { shape, unknownNodes } = compileShape(schema, new Set(protocol));
	const fallbacks: string[] = [];
	const out = maskByShape(shape, value, masker(...(values.length > 0 ? values : [VALUE])), (w) =>
		fallbacks.push(w),
	);
	return { out, fallbacks, unknownNodes };
}

describe("按形状打码：叶子", () => {
	it("按形状打码 A：字面值、枚举、uuid 原样保留，普通字符串打码", () => {
		const schema = z.object({
			kind: z.literal("lit-kind"),
			mode: z.enum(["mode-x", "mode-y"]),
			id: z.uuid(),
			text: z.string(),
		});
		const value = { kind: "lit-kind", mode: "mode-x", id: UUID, text: `before ${VALUE} after` };
		const { out, fallbacks, unknownNodes } = run(
			schema,
			value,
			[],
			"lit-kind",
			"mode-x",
			UUID,
			VALUE,
		);
		expect(out).toEqual({
			kind: "lit-kind",
			mode: "mode-x",
			id: UUID,
			text: "before ****** after",
		});
		expect(fallbacks).toEqual([]);
		expect(unknownNodes).toEqual([]);
	});

	it("按形状打码 B：数字、布尔、null 不动", () => {
		const schema = z.object({ n: z.number(), i: z.int(), b: z.boolean(), z: z.null() });
		const value = { n: 1.5, i: 2, b: true, z: null };
		const { out, fallbacks } = run(schema, value);
		expect(out).toEqual(value);
		expect(fallbacks).toEqual([]);
	});

	it("按形状打码 C：optional、nullable、default 套着的字符串照样处理", () => {
		const schema = z.object({
			a: z.string().optional(),
			b: z.string().nullable(),
			c: z.string().default("d"),
			d: z.string().nullable().optional(),
		});
		const { out } = run(schema, { a: VALUE, b: null, c: VALUE, d: `x${VALUE}` });
		expect(out).toEqual({ a: "******", b: null, c: "******", d: "x******" });
	});

	it("按形状打码 D：带校验的字符串仍是字符串（打码），带校验的 uuid 仍是 uuid（保留）", () => {
		const schema = z.object({
			s: z
				.string()
				.min(1)
				.max(100)
				.refine((v) => v.length > 0),
			u: z.uuid(),
		});
		const { out, unknownNodes } = run(schema, { s: VALUE, u: UUID }, [], VALUE, UUID);
		expect(out).toEqual({ s: "******", u: UUID });
		expect(unknownNodes).toEqual([]);
	});

	it("按形状打码 E：登记的协议路径上的字符串保留，别处同名字段仍打码", () => {
		const schema = z.discriminatedUnion("type", [
			z.object({ type: z.literal("one"), hash: z.string(), note: z.string() }),
			z.object({ type: z.literal("two"), hash: z.string() }),
		]);
		const one = run(schema, { type: "one", hash: VALUE, note: VALUE }, ["one.hash"]);
		expect(one.out).toEqual({ type: "one", hash: VALUE, note: "******" });
		const two = run(schema, { type: "two", hash: VALUE }, ["one.hash"]);
		expect(two.out).toEqual({ type: "two", hash: "******" });
	});

	it("按形状打码 F：值里有字面值字段的位置放了对象：整段打码并报告", () => {
		const schema = z.object({ kind: z.literal("a"), text: z.string() });
		const { out, fallbacks } = run(schema, { kind: { nested: VALUE }, text: "t" });
		expect(JSON.stringify(out)).not.toContain(VALUE);
		expect(fallbacks.length).toBeGreaterThan(0);
	});
});

describe("按形状打码：容器", () => {
	it("按形状打码 G：数组的每一项按元素的形状处理，路径写 `[]`", () => {
		const schema = z.object({
			items: z.array(z.object({ id: z.uuid(), text: z.string() })),
			tags: z.array(z.string()),
		});
		const { out } = run(
			schema,
			{
				items: [
					{ id: UUID, text: VALUE },
					{ id: UUID, text: "plain" },
				],
				tags: [VALUE, "t"],
			},
			[],
			UUID,
			VALUE,
		);
		expect(out).toEqual({
			items: [
				{ id: UUID, text: "******" },
				{ id: UUID, text: "plain" },
			],
			tags: ["******", "t"],
		});
		const protocol = run(
			z.discriminatedUnion("type", [
				z.object({ type: z.literal("p"), list: z.array(z.object({ ref: z.string() })) }),
				z.object({ type: z.literal("q") }),
			]),
			{ type: "p", list: [{ ref: VALUE }] },
			["p.list[].ref"],
		);
		expect(protocol.out).toEqual({ type: "p", list: [{ ref: VALUE }] });
	});

	it("按形状打码 H：不是数组的位置放了数组以外的东西：整段打码并报告", () => {
		const schema = z.object({ items: z.array(z.string()) });
		const { out, fallbacks } = run(schema, { items: { x: VALUE } });
		expect(JSON.stringify(out)).not.toContain(VALUE);
		expect(fallbacks).toHaveLength(1);
		expect(fallbacks[0]).toContain("items");
	});

	it("按形状打码 I：模式里没有的键：键和值都打码，并报告一次", () => {
		const schema = z.object({ a: z.string() });
		const { out, fallbacks } = run(schema, { a: "x", [`k-${VALUE}`]: { deep: [VALUE] } });
		expect(out).toEqual({ a: "x", "k-******": { deep: ["******"] } });
		expect(fallbacks).toHaveLength(1);
	});

	it("按形状打码 J：值不是对象：整段打码并报告", () => {
		const schema = z.object({ a: z.string() });
		const { out, fallbacks } = run(schema, [VALUE]);
		expect(out).toEqual(["******"]);
		expect(fallbacks).toHaveLength(1);
		const text = run(schema, VALUE);
		expect(text.out).toBe("******");
		expect(text.fallbacks).toHaveLength(1);
	});

	it("按形状打码 K：应该是字符串的位置放了对象：整段打码并报告", () => {
		const schema = z.object({ a: z.string() });
		const { out, fallbacks } = run(schema, { a: { b: VALUE } });
		expect(JSON.stringify(out)).not.toContain(VALUE);
		expect(fallbacks).toHaveLength(1);
	});

	it("按形状打码 L：嵌套对象逐层处理", () => {
		const schema = z.object({ a: z.object({ b: z.object({ c: z.string(), d: z.uuid() }) }) });
		const { out } = run(schema, { a: { b: { c: `${VALUE}!`, d: UUID } } }, [], VALUE, UUID);
		expect(out).toEqual({ a: { b: { c: "******!", d: UUID } } });
	});
});

describe("按形状打码：联合", () => {
	const schema = z.discriminatedUnion("type", [
		z.object({ type: z.literal("a"), text: z.string() }),
		z.object({ type: z.literal("b"), n: z.number() }),
	]);

	it("按形状打码 M：按字面字段选分支", () => {
		expect(run(schema, { type: "a", text: VALUE }).out).toEqual({ type: "a", text: "******" });
		expect(run(schema, { type: "b", n: 3 }).out).toEqual({ type: "b", n: 3 });
	});

	it("按形状打码 N：选不到分支：整段打码并报告一次", () => {
		const { out, fallbacks } = run(schema, { type: `x-${VALUE}`, text: VALUE }, [], VALUE);
		expect(out).toEqual({ type: "x-******", text: "******" });
		expect(fallbacks).toHaveLength(1);
	});

	it("按形状打码 O：嵌套的联合展开成同一层分支，名字写 `type/kind`", () => {
		const nested = z.discriminatedUnion("type", [
			z.object({ type: z.literal("top"), text: z.string() }),
			z.discriminatedUnion("kind", [
				z.object({ type: z.literal("plat"), kind: z.literal("x"), ref: z.string() }),
				z.object({ type: z.literal("plat"), kind: z.literal("y"), ref: z.string() }),
			]),
		]);
		const kept = run(nested, { type: "plat", kind: "y", ref: VALUE }, ["plat/y.ref"]);
		expect(kept.out).toEqual({ type: "plat", kind: "y", ref: VALUE });
		expect(kept.fallbacks).toEqual([]);
		const masked = run(nested, { type: "plat", kind: "x", ref: VALUE }, ["plat/y.ref"]);
		expect(masked.out).toEqual({ type: "plat", kind: "x", ref: "******" });
		const missing = run(nested, { type: "plat", kind: "z", ref: VALUE });
		expect(missing.fallbacks).toHaveLength(1);
		expect(JSON.stringify(missing.out)).not.toContain(VALUE);
	});
});

describe("按形状打码：不认识的节点", () => {
	it("按形状打码 P：不认识的节点登记位置，那里按自由文本处理", () => {
		const schema = z.discriminatedUnion("type", [
			z.object({
				type: z.literal("t"),
				any: z.any(),
				rec: z.record(z.string(), z.string()),
			}),
			z.object({ type: z.literal("u") }),
		]);
		const value = { type: "t", any: { a: [VALUE] }, rec: { k: VALUE } };
		const { out, unknownNodes, fallbacks } = run(schema, value);
		expect(JSON.stringify(out)).not.toContain(VALUE);
		expect(unknownNodes).toHaveLength(2);
		expect(unknownNodes.every((entry) => entry.startsWith("t:"))).toBe(true);
		expect(fallbacks).toEqual([]);
	});

	it("按形状打码 Q：联合里有不是对象的选项：整个联合当不认识的节点", () => {
		const schema = z.object({ u: z.union([z.object({ a: z.string() }), z.string()]) });
		const { out, unknownNodes } = run(schema, { u: { a: VALUE } });
		expect(JSON.stringify(out)).not.toContain(VALUE);
		expect(unknownNodes).toHaveLength(1);
		expect(unknownNodes[0]).toContain("union");
	});

	it("按形状打码 R：带转换的字符串当不认识的节点", () => {
		const schema = z.object({ s: z.string().transform((v) => v.trim()) });
		const { out, unknownNodes } = run(schema, { s: VALUE });
		expect(out).toEqual({ s: "******" });
		expect(unknownNodes).toHaveLength(1);
	});
});

describe("按事件模式处理：redactEvent", () => {
	it("按事件模式处理 A：没有要打码的值时，原样返回同一个对象", () => {
		const event = { type: "assistant_delta", text: VALUE };
		expect(redactEvent(new Redactor(), event)).toBe(event);
	});

	it("按事件模式处理 B：协议路径登记里的两条", () => {
		expect([...PROTOCOL_PATHS].sort()).toEqual([
			"platform/commit.hash",
			"user_message.author_user_id",
		]);
	});

	it("按事件模式处理 C：有值时按事件模式处理，对不上的事件整段打码并报告", () => {
		const masked = redactEvent(masker(VALUE), { type: "assistant_delta", text: `a ${VALUE} b` });
		expect(masked).toEqual({ type: "assistant_delta", text: "a ****** b" });
		const fallbacks: string[] = [];
		const reverse = redactEvent(masker(VALUE), { type: "no_such", text: VALUE }, (where) =>
			fallbacks.push(where),
		);
		expect(JSON.stringify(reverse)).not.toContain(VALUE);
		expect(fallbacks).toHaveLength(1);
	});
});
