// 什么样的错误能证明「这次 COMMIT 被数据库明确拒绝」（事务没有提交）：只有数据库对 COMMIT 回的普通错误；其余一律不能证明。
import { DrizzleQueryError } from "drizzle-orm";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { isCommitRejected } from "../src/db/errors.js";

/** 数据库回的错误（pg 解析服务端消息得到的）。 */
function reply(code: string, severity = "ERROR"): pg.DatabaseError {
	const error = new pg.DatabaseError("服务端的消息", 0, "error");
	error.code = code;
	error.severity = severity;
	return error;
}
/** 系统的网络错误。 */
function system(code: string): Error {
	return Object.assign(new Error(`write ${code}`), { code });
}
const wrapped = (query: string, cause: unknown) => new DrizzleQueryError(query, [], cause as Error);

describe("isCommitRejected", () => {
	it("COMMIT 这一步数据库回的普通错误：是", () => {
		expect(isCommitRejected(wrapped("commit", reply("40001")))).toBe(true);
		expect(isCommitRejected(wrapped("COMMIT", reply("23505")))).toBe(true);
	});

	it.each([
		["系统错误（形状像错误码）", wrapped("commit", system("EPIPE"))],
		["系统错误（连接重置）", wrapped("commit", system("ECONNRESET"))],
		["没有错误码的错误", wrapped("commit", new Error("Connection terminated unexpectedly"))],
		["完成情况不明的错误码", wrapped("commit", reply("40003"))],
		["连接类错误码", wrapped("commit", reply("08006"))],
		["运维干预类错误码", wrapped("commit", reply("57P01"))],
		["系统类错误码", wrapped("commit", reply("58030"))],
		["致命级别的错误", wrapped("commit", reply("40001", "FATAL"))],
		["不是数据库的答复、只是长得像五位代码", wrapped("commit", system("ABCDE"))],
		["回滚那一步的错误（提交的结局已经看不到）", wrapped("rollback", reply("40001"))],
		["别的语句的错误", wrapped("insert into artifacts", reply("23505"))],
		["没有包出是哪一条语句", reply("40001")],
		["不是错误", "40001"],
	])("%s：不是", (_label, error) => {
		expect(isCommitRejected(error)).toBe(false);
	});
});
