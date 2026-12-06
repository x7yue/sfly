import { DiagnosticBudget } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { assignTooLargeMessage } from "../src/engine/assign-size.js";
import { withheldNote } from "../src/runs/withheld-secrets.js";

const secret = (name: string) => ({
	name,
	type: "string" as const,
	required: false,
	secret: true,
});

describe("失败说明里的 secret 提示", () => {
	const DECLARATIONS = 3_000;
	const INPUTS = 3_000;

	const watched = (reads: { n: number }, text: string): unknown =>
		new Proxy([text], {
			get(target, key, receiver) {
				reads.n++;
				return Reflect.get(target, key, receiver);
			},
		});

	it("列出取自 secret 参数的引用", () => {
		const reads = { n: 0 };
		const nodeInputs: Record<string, unknown> = {};
		const inputs: Record<string, unknown> = {};
		for (let i = 0; i < INPUTS; i++) {
			nodeInputs[`k${i}`] = watched(reads, "没有引用");
			inputs[`k${i}`] = null;
		}
		nodeInputs.last = "${{ params.s2999 }}";
		inputs.last = null;
		const declarations = Array.from({ length: DECLARATIONS }, (_, i) => secret(`s${i}`));
		const work = { units: 0 };
		const note = withheldNote(nodeInputs, inputs, {}, declarations as never, work);
		expect(note).toContain("s2999 是 null");
		expect(note).not.toContain("s0 ");
		expect(reads.n).toBeLessThanOrEqual(8 * INPUTS);
		expect(work.units).toBeLessThanOrEqual(8 * (DECLARATIONS + INPUTS));
		expect(work.units).toBeGreaterThanOrEqual(DECLARATIONS + INPUTS);
	});

	it("同样的输入、不同个数的声明：结果相同", () => {
		const run = (declared: number) => {
			const reads = { n: 0 };
			const nodeInputs: Record<string, unknown> = {};
			const inputs: Record<string, unknown> = {};
			for (let i = 0; i < 500; i++) {
				nodeInputs[`k${i}`] = watched(reads, "没有引用");
				inputs[`k${i}`] = null;
			}
			const declarations = Array.from({ length: declared }, (_, i) => secret(`s${i}`));
			withheldNote(nodeInputs, inputs, {}, declarations as never);
			return reads.n;
		};
		expect(run(2_000)).toBe(run(1_000));
	});

	it("结果：按声明的顺序列出", () => {
		const note = withheldNote(
			{
				a: "x ${{ params.b }} y",
				c: { deep: ["${{ params.a }}"] },
				d: "${{ params.z }}",
				e: "${{ params.c }}",
			},
			{ a: null, c: null, d: null, e: "有值" },
			{ c: "已给" },
			[secret("a"), secret("b"), secret("c"), secret("z")] as never,
		);
		expect(note).toContain("a、b、z 是 null");
		expect(note).not.toContain("c 是");
		expect(withheldNote({ a: "${{ params.a }}" }, { a: "值" }, {}, [secret("a")] as never)).toBe(
			"",
		);
	});
});

describe("输入太大的失败说明", () => {
	it("只列出一部分输入，并提示还有其他输入", () => {
		const KEYS = 200_000;
		const target: Record<string, unknown> = {};
		for (let i = 0; i < KEYS; i++) target[`k${i}`] = 1;
		const visited = { n: 0 };
		const inputs = new Proxy(target, {
			getOwnPropertyDescriptor(t, key) {
				visited.n++;
				return Reflect.getOwnPropertyDescriptor(t, key);
			},
		});
		const budget = new DiagnosticBudget(2_000);
		const { message, more, listed } = assignTooLargeMessage({
			subject: "节点 s",
			inputs,
			budget,
			lowerBound: 10_000_000,
			limit: 1_000_000,
		});
		expect(more).toBe(true);
		expect(listed).toBeGreaterThan(0);
		expect(listed).toBeLessThan(2_100);
		expect(visited.n).toBeLessThanOrEqual(2 * (listed + 2));
		expect(message).toContain("没有统计");
		expect(message).not.toMatch(/\d{5,} 个输入/);
	});

	it("输入都能列出时全部列出", () => {
		const { message, more, listed } = assignTooLargeMessage({
			subject: "节点 s",
			inputs: { a: "x", b: "y" },
			budget: new DiagnosticBudget(10_000),
			lowerBound: 10_000_000,
			limit: 1_000_000,
		});
		expect(more).toBe(false);
		expect(listed).toBe(2);
		expect(message).not.toContain("没有统计");
	});
});
