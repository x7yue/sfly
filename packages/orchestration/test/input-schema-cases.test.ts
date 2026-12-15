// 节点输入 schema 校验：用例在共用用例表 testdata/input-schema-cases.json 里，Python（sdk/python/tests/test_input_schema_cases.py）读同一张表。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { inputProblems, type NodeTypeIo } from "../src/index.js";

type Case = {
	name: string;
	schema: NodeTypeIo["inputs"];
	inputs: Record<string, unknown>;
};

const table = JSON.parse(
	readFileSync(new URL("../../../testdata/input-schema-cases.json", import.meta.url), "utf8"),
) as {
	cases: (Case & { problems: string[] })[];
	divergent_cases: (Case & { ts: string[]; py: string[]; why: string })[];
};

describe("共用用例表 testdata/input-schema-cases.json", () => {
	it.each(table.cases)("$name", ({ schema, inputs, problems }) => {
		expect(inputProblems(schema, inputs)).toEqual(problems);
	});

	// 已知差异（表里的 known_differences）：控制面这一侧读出 ts，Python 那一侧另有一份。
	it.each(table.divergent_cases)("$name：控制面读出 ts", ({ schema, inputs, ts, py }) => {
		const problems = inputProblems(schema, inputs);
		expect(problems).toEqual(ts);
		// 表里这条是已知差异：两端必须读出不同结果。两端一致说明差异已经不存在，这条不该再留在 divergent_cases 里（该挪进 cases）。
		expect(problems).not.toEqual(py);
	});
});
