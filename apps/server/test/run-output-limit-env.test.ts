import { DEFAULT_RUN_NODE_OUTPUT_LIMIT_BYTES } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { numericOptionProblems, readEnvSettings } from "../src/config/env-settings.js";
import { runOutputLimitOf } from "../src/engine/dispatch-limits.js";

const MB = 1024 * 1024;
const NAME = "SFLY_RUN_OUTPUT_LIMIT_MB";
const MIN = 2 * MB;

const read = (value: string | undefined) =>
	readEnvSettings(value === undefined ? {} : { [NAME]: value }).runOutputLimitBytes;

const rejected = (value: string): string => {
	try {
		read(value);
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error(`${JSON.stringify(value)} 没有被拒绝`);
};

describe("运行节点结果总量：环境变量", () => {
	it("环境变量：场景 1", () => {
		expect(read(undefined)).toBeUndefined();
		expect(read("")).toBeUndefined();
		expect(read("  ")).toBeUndefined();
		expect(runOutputLimitOf(undefined, undefined)).toBe(DEFAULT_RUN_NODE_OUTPUT_LIMIT_BYTES);
	});

	it("环境变量：场景 2", () => {
		expect(read(String(MIN / MB))).toBe(MIN);
		expect(read("4.5")).toBe(4.5 * MB);
		expect(read(" 128 ")).toBe(128 * MB);
	});

	it("环境变量：场景 3", () => {
		const bad = ["1.99", "0", "-1", "abc", "10MB", "Infinity", "NaN", "0x10", "1e400"];
		for (const value of bad) expect(rejected(value), value).toBe(`${NAME} 的值无效`);
	});

	it("环境变量：场景 4", () => {
		expect(() => readEnvSettings({ [NAME]: "abc", SFLY_RETENTION_DAYS: "abc" })).toThrow(
			`${NAME} 的值无效`,
		);
	});
});

describe("运行节点结果总量：程序选项", () => {
	it("程序选项：场景 1", () => {
		expect(numericOptionProblems({})).toEqual([]);
		expect(numericOptionProblems({ runOutputLimitBytes: MIN })).toEqual([]);
		expect(numericOptionProblems({ runOutputLimitBytes: MIN - 1 })).toEqual([
			"runOutputLimitBytes 的值无效",
		]);
		expect(numericOptionProblems({ runOutputLimitBytes: 0.5 })).toEqual([
			"runOutputLimitBytes 的值无效",
		]);
	});
});

describe("运行节点结果总量：取值顺序", () => {
	it("取值顺序：场景 1", () => {
		expect(runOutputLimitOf(5 * MB, undefined)).toBe(5 * MB);
		expect(runOutputLimitOf(5 * MB, { limits: { runOutputBytes: 7 } })).toBe(7);
		expect(runOutputLimitOf(undefined, { limits: { runInputBytes: 9 } })).toBe(
			DEFAULT_RUN_NODE_OUTPUT_LIMIT_BYTES,
		);
	});
});
