import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expect, it } from "vitest";

const usesAgent = /\b(agentBinary|startRealAgent|startAgentPair)\(/;
// 打包测试：没有打包结果（bundleDir）、没有准备 v0.5.0 的 Agent（legacyDir）时跳过，跟着 test:bundle 才跑。
const marked =
	/^describeWithAgent\(|describe\.skipIf\(!bundleDir\)|describe\.skipIf\(!legacyDir \|\| agentUnavailableReason\(\) !== undefined\)/m;

it("启动真实 Agent 的测试文件都用 describeWithAgent，macOS 上才会跳过而不是失败", () => {
	const unmarked = readdirSync(import.meta.dirname).filter((name) => {
		if (!name.endsWith(".test.ts") || name === basename(import.meta.filename)) return false;
		const source = readFileSync(join(import.meta.dirname, name), "utf8");
		return usesAgent.test(source) && !marked.test(source);
	});
	expect(
		unmarked,
		"把顶层 describe 换成 support/describe-with-agent.ts 的 describeWithAgent",
	).toEqual([]);
});
