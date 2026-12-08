// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { OrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	documentWarnings,
	fingerprintWork,
	type NodeTypeIo,
	type PackageCatalog,
	packageKey,
} from "../src/index.js";

// 很大的场景：警告检查照常完成。

const RUN = { type: "object", "x-sfly-type": "run_state" };
const named = (count: number, length: number, prefix: string) =>
	Array.from({ length: count }, (_, i) => `${prefix}${i}`.padEnd(length, "n"));

/** 检查一份文档，返回处理名字的总量。 */
function work(run: () => void): number {
	fingerprintWork.chars = 0;
	run();
	return fingerprintWork.chars;
}

const catalogOf = (
	inputs: { names: string[]; schema: Record<string, unknown> } | undefined,
): PackageCatalog =>
	new Map<string, NodeTypeIo[]>([
		[
			packageKey("demo", "1.0.0"),
			[
				{
					name: "fetch",
					inputs: inputs
						? {
								type: "object",
								properties: Object.fromEntries(inputs.names.map((n) => [n, inputs.schema])),
								required: inputs.names,
							}
						: { type: "object", properties: {} },
					outputs: { type: "object", properties: {} },
				},
			],
		],
	]);

const packageChain = (nodes: Record<string, unknown>[]) =>
	OrchestrationDocument.parse({
		default_agent: "a",
		packages: { demo: "1.0.0" },
		nodes: [{ id: "entry", kind: "entry" }, ...nodes],
		edges: ["entry", ...nodes.map((n) => n.id as string)].slice(1).map((to, i, all) => ({
			from: i === 0 ? "entry" : (all[i - 1] as string),
			to,
			kind: "chain",
		})),
	});

describe("很大的场景：警告检查照常完成", () => {
	it("情形一", () => {
		const measure = (nameLength: number, references: number) => {
			const input = "i".padEnd(nameLength, "n");
			const value = Array.from(
				{ length: references },
				(_, i) => `\${{ nodes.z${i}.outputs.body }}`,
			).join(",");
			const doc = packageChain([
				{ id: "a", kind: "package", package: "demo", node: "fetch", inputs: { [input]: value } },
			]);
			return work(() => documentWarnings(doc, catalogOf(undefined), { agents: new Set(["a"]) }));
		};
		expect(measure(8000, 800) / measure(2000, 200)).toBeLessThan(5);
	});

	it("情形二", () => {
		const measure = (nodes: number, nameLength: number) => {
			const params = named(30, nameLength, "p").map((name) => ({
				name,
				type: "string",
				required: true,
			}));
			const spawns = Array.from({ length: nodes }, (_, i) => ({ id: `s${i}`, kind: "async" }));
			const doc = OrchestrationDocument.parse({
				nodes: [
					{ id: "entry", kind: "entry" },
					...spawns,
					{ id: "sub", kind: "subflow_entry", name: "s", params },
				],
				edges: [
					...["entry", ...spawns.map((n) => n.id)].slice(1).map((to, i, all) => ({
						from: i === 0 ? "entry" : (all[i - 1] as string),
						to,
						kind: "chain",
					})),
					...spawns.map((n) => ({ from: n.id, to: "sub", kind: "dispatch" })),
				],
			});
			return work(() => documentWarnings(doc, new Map()));
		};
		expect(measure(80, 4000) / measure(20, 1000)).toBeLessThan(5);
	});

	it.each([
		["情形三", { type: "string" }],
		["情形四", RUN],
	] as const)("%s", (_label, schema) => {
		const measure = (nodes: number, nameLength: number) => {
			const catalog = catalogOf({ names: named(30, nameLength, "r"), schema });
			const doc = packageChain(
				Array.from({ length: nodes }, (_, i) => ({
					id: `n${i}`,
					kind: "package",
					package: "demo",
					node: "fetch",
					inputs: {},
				})),
			);
			return work(() => documentWarnings(doc, catalog, { agents: new Set(["a"]) }));
		};
		expect(measure(80, 4000) / measure(20, 1000)).toBeLessThan(5);
	});
});
