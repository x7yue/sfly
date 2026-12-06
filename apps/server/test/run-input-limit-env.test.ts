import { DEFAULT_RUN_NODE_INPUT_LIMIT_BYTES, MAX_SERVER_MESSAGE_BYTES } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { numericOptionProblems, readEnvSettings } from "../src/config/env-settings.js";
import { runInputLimitOf } from "../src/engine/dispatch-limits.js";

const MB = 1024 * 1024;
const NAME = "SFLY_RUN_INPUT_LIMIT_MB";

const read = (value: string | undefined) =>
	readEnvSettings(value === undefined ? {} : { [NAME]: value }).runInputLimitBytes;

const rejected = (value: string): string => {
	try {
		read(value);
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error(`${JSON.stringify(value)} 没有被拒绝`);
};

describe("运行节点输入总量的上限：环境变量", () => {
	it("没设置、空串、只有空白：没有给值", () => {
		expect(read(undefined)).toBeUndefined();
		expect(read("")).toBeUndefined();
		expect(read("  ")).toBeUndefined();
		expect(runInputLimitOf(undefined, undefined)).toBe(DEFAULT_RUN_NODE_INPUT_LIMIT_BYTES);
	});

	it("恰好等于最小值的通过，可以带小数", () => {
		expect(read(String(MAX_SERVER_MESSAGE_BYTES / MB))).toBe(MAX_SERVER_MESSAGE_BYTES);
		expect(read("4.5")).toBe(4.5 * MB);
		expect(read(" 8 ")).toBe(8 * MB);
	});

	it("不合格的值启动失败，说明里只有变量名，不回显填的值，不写范围", () => {
		const bad = [
			"3.99",
			"0",
			"-1",
			"abc",
			"10MB",
			"Infinity",
			"NaN",
			"0x10",
			"1e400",
			"9007199254740993",
		];
		for (const value of bad) expect(rejected(value), value).toBe(`${NAME} 的值无效`);
	});

	it("几个变量一起不合法时，这一项也在其中", () => {
		expect(() => readEnvSettings({ [NAME]: "abc", SFLY_RETENTION_DAYS: "abc" })).toThrow(
			`${NAME} 的值无效`,
		);
	});
});

describe("运行节点输入总量的上限：程序选项", () => {
	it("和环境变量同样的取值要求，说明里没有填的值", () => {
		expect(numericOptionProblems({})).toEqual([]);
		expect(numericOptionProblems({ runInputLimitBytes: MAX_SERVER_MESSAGE_BYTES })).toEqual([]);
		expect(numericOptionProblems({ runInputLimitBytes: MAX_SERVER_MESSAGE_BYTES - 1 })).toEqual([
			"runInputLimitBytes 的值无效",
		]);
		expect(numericOptionProblems({ runInputLimitBytes: 0.5 })).toEqual([
			"runInputLimitBytes 的值无效",
		]);
	});
});

describe("运行节点输入总量的上限：取值顺序", () => {
	it("取值按固定的先后次序", () => {
		expect(runInputLimitOf(5 * MB, undefined)).toBe(5 * MB);
		expect(runInputLimitOf(5 * MB, { limits: { runInputBytes: 7 } })).toBe(7);
		expect(runInputLimitOf(undefined, { limits: {} })).toBe(DEFAULT_RUN_NODE_INPUT_LIMIT_BYTES);
	});
});
