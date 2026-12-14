// 结果被拒收时的分类（#1231，src/engine/result-rejection.ts）：暂时性的让 Agent 重连后重发，永久的回 Nack。
import { describe, expect, it } from "vitest";
import { BorrowTimeoutError } from "../src/db/engine-waits.js";
import { classifyResultError } from "../src/engine/result-rejection.js";

const dbError = (code: string, message = "boom") => Object.assign(new Error(message), { code });

describe("保存任务结果失败是不是暂时的", () => {
	it.each([
		["争用：死锁", dbError("40P01")],
		["争用：序列化失败", dbError("40001")],
		["争用：锁不可用", dbError("55P03")],
		["语句没执行完", dbError("57014")],
		["连接正在结束", dbError("57P01")],
		["连接异常（08 开头）", dbError("08006")],
		[
			"连不上数据库",
			Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" }),
		],
		["连接被中断", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })],
		["连接数用完（53 开头）", dbError("53300")],
		["磁盘满（53 开头）", dbError("53100")],
		["内存不够（53 开头）", dbError("53200")],
		["只读（主备切换）", dbError("25006")],
		["借不到连接", new BorrowTimeoutError()],
		["外层包着的", new Error("Failed query: update tasks", { cause: dbError("40001") })],
	])("%s：暂时", (_name, error) => {
		expect(classifyResultError(error)).toBe("transient");
	});

	it.each([
		["连接突然断掉（pg 抛的，没有 code）", new Error("Connection terminated unexpectedly")],
		[
			"连接已经出过错（pg 抛的，没有 code）",
			new Error("Client has encountered a connection error and is not queryable"),
		],
		["连接已关闭（pg 抛的，没有 code）", new Error("Client was closed and is not queryable")],
		["连接正常结束（pg 抛的，没有 code）", new Error("Connection terminated")],
		[
			"drizzle 包着 pg 的连接错误（外层没有 code）",
			new Error("Failed query: update tasks set …", {
				cause: new Error("Connection terminated unexpectedly"),
			}),
		],
	])("%s：暂时", (_name, error) => {
		expect(classifyResultError(error)).toBe("transient");
	});

	it.each([
		["触发器拒绝写入", dbError("P0001", "injected write failure")],
		["违反非空", dbError("23502")],
		["数据类型不对", dbError("22P02")],
		["未定义的对象", dbError("42703")],
		["没有错误码", new Error("something went wrong")],
		["不是错误的值", "boom"],
	])("%s：永久", (_name, error) => {
		expect(classifyResultError(error)).toBe("permanent");
	});

	it("连不上数据库时 pg 抛出的聚合错误：看每个成员", () => {
		const error = new AggregateError(
			[dbError("08006"), Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" })],
			"",
		);
		expect(classifyResultError(error)).toBe("transient");
		expect(classifyResultError(new AggregateError([dbError("23502")], ""))).toBe("permanent");
	});
});
