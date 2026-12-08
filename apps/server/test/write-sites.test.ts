// 写数据库时要先取得独占的地方都登记过（#1185）：新增一处、或者某个文件里的个数变了，这个测试就红，提示作者回来决定这一处归哪一类。
// 读源码的测试：数每个文件里（不算注释行）这类写法的行数，和下面的登记表对照。
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "../src");

/** 每一类的做法。 */
const KINDS = {
	request: "请求里的写：事务的第一条语句是 `limitWriteLockWait`",
	inEngine: "引擎里的写：经 `engineTransaction`",
	background: "后台清理：自己的处理，放弃这一轮",
	startup: "启动时的迁移",
	inTransaction: "在上面某一类的事务里，不单独处理",
	unbounded: "不另外处理：持有的一方几条语句就结束",
	noWait: "不等：跳过被占着的行",
	enqueue: "运行通知入队：次序见 `src/feishu/feishu-queue.ts`",
} as const;
type Kind = keyof typeof KINDS;

/** 文件 → [行数, 类别]。 */
const REGISTRY: Record<string, [number, Kind]> = {
	"actions/task-actions.ts": [2, "unbounded"],
	"agents/agent-credentials.ts": [1, "request"],
	"agents/peer-tickets.ts": [2, "request"],
	"artifacts/artifact-store.ts": [1, "request"],
	"auth/accounts.ts": [1, "request"],
	"auth/tokens.ts": [1, "request"],
	"engine/dispatch-protocol.ts": [5, "inEngine"],
	"engine/dispatch-queue.ts": [1, "inEngine"],
	"engine/engine.ts": [5, "inEngine"],
	"engine/foreign-agent-tasks.ts": [1, "inEngine"],
	"engine/removed-nodes.ts": [1, "inEngine"],
	"feishu/feishu-queue.ts": [3, "enqueue"],
	"metrics/metric-retention.ts": [4, "background"],
	"metrics/task-metrics.ts": [1, "unbounded"],
	"orchestrations/orchestration-store.ts": [5, "request"],
	"packages/package-repository.ts": [2, "request"],
	"packages/session-builds.ts": [1, "noWait"],
	"pending-operations/pending-operations.ts": [4, "request"],
	"presets/preset-store.ts": [2, "request"],
	"projects/project-members.ts": [2, "request"],
	"retention/retention.ts": [2, "background"],
	"runs/trigger-admission.ts": [1, "inEngine"],
	"secrets/history-runs.ts": [1, "background"],
	"secrets/preset-secret-move.ts": [1, "startup"],
	"secrets/project-secrets.ts": [2, "request"],
	"secrets/version-secret-move.ts": [1, "startup"],
	"sessions/session-events.ts": [1, "unbounded"],
	"sessions/session-grants.ts": [3, "inTransaction"],
	"sessions/session-rows.ts": [1, "inTransaction"],
	"sessions/session-store.ts": [1, "request"],
};

const LOCK = /\.for\(|pg_advisory_xact_lock|lock table|for update|skip locked/i;

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sourceFiles(path);
		return entry.name.endsWith(".ts") ? [path] : [];
	});
}

/** 不算注释行的源码行。 */
const codeLines = (path: string): string[] =>
	readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line));

const scanned = () =>
	Object.fromEntries(
		sourceFiles(SRC)
			.map((path) => [
				relative(SRC, path),
				codeLines(path).filter((line) => LOCK.test(line)).length,
			])
			.filter(([, count]) => (count as number) > 0),
	) as Record<string, number>;

describe("取得独占的地方都登记过", () => {
	it("每个文件里的个数和登记表一致（新增或个数变了：回来决定归哪一类、改登记表）", () => {
		const found = scanned();
		const registered = Object.fromEntries(Object.entries(REGISTRY).map(([f, [n]]) => [f, n]));
		expect(found).toEqual(registered);
	});

	it("登记为请求里的写的文件都用了 `limitWriteLockWait`，别的类别的文件不用", () => {
		for (const [file, [, kind]] of Object.entries(REGISTRY)) {
			const uses = codeLines(join(SRC, file)).some((line) =>
				/limitWriteLockWait|limitLockWait/.test(line),
			);
			expect(uses, `${file}（${KINDS[kind]}）`).toBe(kind === "request");
		}
	});

	it("运行通知入队只有两个调用方：ctx.notify 的事务，和引擎事务最后阶段的批量入队", () => {
		const callers = sourceFiles(SRC)
			.map(
				(path) =>
					[
						relative(SRC, path),
						codeLines(path).filter((l) => l.includes("enqueueFeishuMessage(")).length,
					] as const,
			)
			.filter(([file, n]) => n > 0 && file !== "feishu/feishu-queue.ts");
		expect(callers).toEqual([
			["feishu/engine-notifications.ts", 1],
			["feishu/task-notifications.ts", 1],
		]);
	});

	it("引擎的运行通知入队只出现在最后阶段的批量入队里，并且先处理所有引用的行", () => {
		const text = readFileSync(join(SRC, "feishu/engine-notifications.ts"), "utf8");
		const flush = text.indexOf("async #flush");
		expect(flush).toBeGreaterThan(0);
		const call = text.indexOf("enqueueFeishuMessage(savepoint");
		const rows = text.indexOf("lockReferencedRows(step.tx");
		expect(call).toBeGreaterThan(flush);
		expect(rows).toBeGreaterThan(flush);
		expect(rows).toBeLessThan(call);
		expect(text.indexOf("enqueueFeishuMessage(savepoint", call + 1)).toBe(-1);
	});

	it("次序：运行行在任务行之前；ctx.notify 先处理引用的行、再入队", () => {
		const queue = readFileSync(join(SRC, "feishu/feishu-queue.ts"), "utf8");
		const runs = queue.indexOf(".from(runs)");
		const tasks = queue.indexOf(".from(tasks)");
		expect(runs).toBeGreaterThan(0);
		expect(tasks).toBeGreaterThan(runs);
		const notify = readFileSync(join(SRC, "feishu/task-notifications.ts"), "utf8");
		const rows = notify.indexOf("lockReferencedRows(tx");
		expect(rows).toBeGreaterThan(0);
		expect(notify.indexOf("enqueueFeishuMessage(tx")).toBeGreaterThan(rows);
	});
});
