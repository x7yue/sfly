// 用虚拟定时器的测试必须 await 每一次 advance（#419）。
//
// `ManualClock.advance` 在虚拟定时器下等这一段时间里到期的事做完：扫描、超时处理、它们触发的数据库写入，
// 都在它返回的 Promise 里。漏写 await 时推进照样发生，但断言在回调跑完之前就执行了——测试看起来还通过，
// 其实什么都没验证。默认的真实定时器下 advance 只改时间、效果是同步的，没有这个风险；所以这里只检查
// 用了虚拟定时器的文件：一个测试迁移到虚拟定时器时自动开始被检查，还在用真实定时器的不用动。
//
// 判据：`X.advance(…)` 不能是一条独立语句。`await clock.advance(…)`、`void clock.advance(…)`、赋值、
// 作为回调体（`cp.restart(() => clock.advance(ms))`，由回调的调用方等）都不算。
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./support/agent-binary.js";

const testDir = join(repoRoot, "apps", "server", "test");
/** 虚拟定时器只在构造 ManualClock 时传，这个写法就是「这个文件用了虚拟定时器」。 */
const VIRTUAL_TIMERS = 'timers: "virtual"';

function testFiles(dir: string): string[] {
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
		.map((entry) => join(entry.parentPath, entry.name))
		.sort();
}

/** 独立成句的 `X.advance(…)` 的位置（`文件:行: 写法`）。返回值没人接，回调就在自己的 Promise 里跑。 */
function bareAdvanceCalls(source: string, file: string): string[] {
	const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
	const found: string[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isExpressionStatement(node)) {
			let expr: ts.Expression = node.expression;
			while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
			const call =
				ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)
					? expr.expression
					: undefined;
			if (call?.name.text === "advance") {
				const line = parsed.getLineAndCharacterOfPosition(call.getStart(parsed)).line + 1;
				found.push(`${relative(repoRoot, file)}:${line}: ${expr.getText(parsed)}`);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(parsed);
	return found;
}

describe("用虚拟定时器的测试", () => {
	it("检查本身：独立成句的 advance 报出来，await、void、赋值、回调体不报", () => {
		const sample = [
			"await clock.advance(1);",
			"clock.advance(2);",
			"void clock.advance(3);",
			"const done = clock.advance(4);",
			"await cp.restart(() => clock.advance(5));",
			"if (ready) clock.advance(6);",
			"await clock.advance(7);",
		].join("\n");
		expect(bareAdvanceCalls(sample, "sample.ts").map((line) => line.split(": ")[1])).toEqual([
			"clock.advance(2)",
			"clock.advance(6)",
		]);
	});

	it("每一次 advance 都 await 了（没 await 的话断言在定时器跑完之前就执行了）", () => {
		const offenders = testFiles(testDir)
			.filter((file) => readFileSync(file, "utf8").includes(VIRTUAL_TIMERS))
			.flatMap((file) => bareAdvanceCalls(readFileSync(file, "utf8"), file));
		expect(
			offenders,
			"这些 advance 的返回值没人接：虚拟定时器下到期的事要在它返回的 Promise 里做完，漏了 await 断言就会在回调跑完之前执行。加 await（或者 `void`，如果确实不等这一轮）。",
		).toEqual([]);
	});
});
