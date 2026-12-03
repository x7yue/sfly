import { describe, expect, test } from "vitest";
import { ApiError } from "#/lib/api";
import { displayNameProblem, loginNameProblem, passwordProblems, userActionError } from "./form";

describe("loginNameProblem：照库里的约束，小写字母、数字、下划线，1–32", () => {
	test.each([
		["alice", undefined],
		["  bob_2  ", undefined],
		["a".repeat(32), undefined],
		["", "填写登录名"],
		["   ", "填写登录名"],
		["Alice", "小写"],
		["a-b", "连字符"],
		["a".repeat(33), "1–32"],
		["张三", "小写"],
	])("%j", (input, expected) => {
		const problem = loginNameProblem(input);
		if (expected === undefined) expect(problem).toBeUndefined();
		else expect(problem).toContain(expected);
	});
});

describe("displayNameProblem", () => {
	test.each([
		["张三", false],
		["", true],
		["   ", true],
		["a".repeat(64), false],
		["a".repeat(65), true],
		["a​b", true],
	])("%j → 有问题：%s", (input, bad) => {
		expect(displayNameProblem(input) !== undefined).toBe(bad);
	});
});

describe("passwordProblems：两遍一致、长度在范围内；提示里不出现密码", () => {
	test("合格", () => {
		expect(passwordProblems("long-enough-1", "long-enough-1")).toEqual({});
	});
	test("太短", () => {
		expect(passwordProblems("short", "short").password).toContain("8");
	});
	test("太长", () => {
		expect(passwordProblems("x".repeat(129), "x".repeat(129)).password).toContain("128");
	});
	test("空的", () => {
		expect(passwordProblems("", "")).toEqual({
			password: expect.stringContaining("填写密码"),
			again: "再输入一遍密码",
		});
	});
	test("两遍不一致", () => {
		expect(passwordProblems("long-enough-1", "long-enough-2").again).toBe("两次输入的密码不一致");
	});
	test("提示文字里没有输入的密码", () => {
		const secret = "hunter2-hunter2";
		const text = JSON.stringify(passwordProblems(secret, `${secret}x`));
		expect(text).not.toContain("hunter2");
	});
});

describe("userActionError：只用错误码和控制面的话，不带请求体", () => {
	const api = (code: string, message = "控制面的话") =>
		new ApiError({ status: 409, code, message, method: "POST", path: "/users" });
	test("登录名重复", () => {
		expect(userActionError("create", api("login_name_taken"))).toContain("登录名已经有人用了");
	});
	test("停用自己、重置自己的密码", () => {
		expect(userActionError("disable", api("cannot_disable_self"))).toContain("不能停用自己");
		expect(userActionError("reset-password", api("cannot_reset_self"))).toContain("修改密码");
	});
	test("别的错误用控制面的话，不碰 details", () => {
		const error = new ApiError({
			status: 400,
			code: "invalid_request",
			message: "body.password: 密码至少 8 个字符",
			details: [{ input: "hunter2-hunter2" }],
			method: "POST",
			path: "/users",
		});
		const text = userActionError("create", error);
		expect(text).toBe("没有建成：body.password: 密码至少 8 个字符");
		expect(text).not.toContain("hunter2");
	});
	test("连不上", () => {
		expect(userActionError("enable", new TypeError("Failed to fetch"))).toBe(
			"没有恢复：Failed to fetch",
		);
	});
});
