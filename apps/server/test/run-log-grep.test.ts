// 切入点 A：按运行合并读取日志时的关键字搜索（#459）。两台假 Agent 经 gRPC 上报日志（各自的 Agent 时间偏差不同），
// 通过 HTTP 按关键字读合并后的日志：在控制面一侧过滤、可与级别和节点组合，每个匹配带上前后各几行；游标与不搜索时同一套。
import {
	encodeRunLogScope,
	logsApi,
	type RunLogLine,
	type RunLogPage,
	runsApi,
} from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { echo, orchestration, spawn } from "./support/chains.js";
import { eventually } from "./support/eventually.js";
import { agentClock, FakeAgent, LogLevel, LogSource } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/**
 * 主链 entry → spawn → z（失败重试 1 次）→ a，spawn 派发子流程「回放」sub → s（在 agent-b 上执行）。
 * z 与 s 并行排在时间上：搜索时两边的行要按控制面时间交错显示。
 */
const DOC = orchestration(
	[
		[{ id: "entry", kind: "entry" }, spawn("spawn"), { ...echo("z"), retries: 1 }, echo("a")],
		[
			{ id: "sub", kind: "subflow_entry", name: "回放", params: [] },
			{ ...echo("s"), agent: "agent-b" },
		],
	],
	[["spawn", "sub"]],
);

const T0 = Date.parse("2026-03-01T00:00:00.000Z");
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** 两台 Agent 的 Agent 时间都与控制面不一致，而且方向相反：按 Agent 时间排序会把 agent-b 的行全排在前面。 */
const AGENTS = {
	"agent-a": { agentT0: T0 + 613 * DAY, m0: 5_000 },
	"agent-b": { agentT0: T0 - DAY, m0: 90_000 },
} as const;
type AgentName = keyof typeof AGENTS;

describe("按运行合并读取日志时按关键字搜索", () => {
	let cp: TestControlPlane;
	let clock: ManualClock;
	const agents: FakeAgent[] = [];

	beforeEach(() => {
		clock = new ManualClock(iso(T0));
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
	});

	const setup = async (options: { logScanBytes?: number } = {}) => {
		cp = await startTestControlPlane({ clock, leaseMs: 30 * DAY, ...options });
		const api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["text"] });
		const connect = async (name: AgentName) => {
			const { agentT0, m0 } = AGENTS[name];
			const agent = await FakeAgent.connect(cp.grpcUrl, { name, ...agentClock(agentT0, m0) });
			agents.push(agent);
			return agent;
		};
		const a = await connect("agent-a");
		const b = await connect("agent-b");
		const runId = await api.triggerOk(await api.orchestrationWith(DOC));
		return { a, b, runId };
	};

	/** 第 seq 行：Agent 在控制面时间 T0 + atMs 读到它（Agent 时间按这台 Agent 的偏差，单调时钟读数照实走）。 */
	const line = (
		agent: FakeAgent,
		seq: number,
		atMs: number,
		text: string,
		level = LogLevel.INFO,
	) => {
		const { agentT0, m0 } = AGENTS[agent.name as AgentName];
		return {
			seq: BigInt(seq),
			timeUnixMs: BigInt(agentT0 + atMs),
			monotonicMs: BigInt(m0 + atMs),
			source: LogSource.STDOUT,
			level,
			text,
		};
	};

	const page = async (runId: string, query = ""): Promise<RunLogPage> => {
		const res = await cp.fetch(`/runs/${runId}/logs${query ? `?${query}` : ""}`);
		expect(res.status, await res.clone().text()).toBe(200);
		return logsApi.runPage.response.parse(await res.json());
	};
	/** 等合并结果里有 n 行。 */
	const settled = async (runId: string, n: number) => {
		await eventually(async () => expect((await page(runId, "limit=1000")).lines).toHaveLength(n));
		return page(runId, "limit=1000");
	};
	const query = (params: Record<string, string | number>) =>
		new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
	/** 从最新一页用 before 游标往前翻，直到读到开头；返回各页，从新到旧。extra 是每个请求都带的范围、级别、关键字参数。 */
	const pagesToStart = async (
		runId: string,
		limit: number,
		first?: RunLogPage,
		extra: Record<string, string> = {},
	) => {
		const pages = [first ?? (await page(runId, query({ limit, ...extra })))];
		for (let last = pages[0]; !last?.reached_start; last = pages.at(-1)) {
			if (!last || pages.length > 200) throw new Error("翻不到开头");
			pages.push(await page(runId, query({ limit, ...extra, before: last.before })));
		}
		return pages;
	};
	/** 各页（从新到旧）按时间先后拼起来。 */
	const joined = (pages: RunLogPage[]) => pages.toReversed().flatMap((p) => p.lines);
	/** 从 after 游标往后接续，直到读到末尾；返回读到的全部行。 */
	const linesAfter = async (
		runId: string,
		after: string,
		limit: number,
		extra: Record<string, string> = {},
	) => {
		const lines: RunLogLine[] = [];
		for (let cursor = after, n = 0; ; n++) {
			if (n > 200) throw new Error("接续不完");
			const next = await page(runId, query({ limit, ...extra, after: cursor }));
			lines.push(...next.lines);
			if (next.reached_end) return lines;
			expect(next.after, "没读到末尾时游标要往后走").not.toBe(cursor);
			cursor = next.after;
		}
	};
	/** 等这个任务自己的日志（按任务的接口）有 n 行：扫描量很小时合并结果一页读不完。 */
	const ownLines = (task: { taskId: string }, n: number) =>
		eventually(async () => {
			const own = logsApi.page.response.parse(
				await (await cp.fetch(`/tasks/${task.taskId}/logs`)).json(),
			);
			expect(own.lines).toHaveLength(n);
		});
	const taskOf = async (runId: string, nodeId: string, attempt: number) => {
		const run = runsApi.get.response.parse(await (await cp.fetch(`/runs/${runId}`)).json());
		for (const chain of run.chains) {
			const task = chain.nodes
				.find((n) => n.node_id === nodeId)
				?.attempts.find((t) => t.attempt === attempt);
			if (task) return { task, chain };
		}
		throw new Error(`${nodeId} 第 ${attempt} 次不在运行里`);
	};

	/**
	 * 两个任务共 10 行，按控制面时间交错：
	 * z1 的 1..5 在 1s..5s，s 的 1..5 在 1.5s..5.5s；其中三行含 error（大小写各异），两行是 error 级别。
	 */
	const grepped = async (options: { logScanBytes?: number } = {}) => {
		const { a, b, runId } = await setup(options);
		const z1 = await a.nextAssign();
		const s = await b.nextAssign();
		a.logs(z1, [
			line(a, 1, 1_000, "boot"),
			line(a, 2, 2_000, "Connecting to database"),
			line(a, 3, 3_000, "retry 1", LogLevel.WARN),
			line(a, 4, 4_000, "Error: timeout", LogLevel.WARN),
			line(a, 5, 5_000, "done"),
		]);
		b.logs(s, [
			line(b, 1, 1_500, "sub boot"),
			line(b, 2, 2_500, "ERROR: db down", LogLevel.ERROR),
			line(b, 3, 3_500, "sub retry"),
			line(b, 4, 4_500, "sub error again", LogLevel.WARN),
			line(b, 5, 5_500, "sub done"),
		]);
		const main = (await taskOf(runId, "z", 1)).chain.id;
		await settled(runId, 10);
		return { a, b, runId, z1, s, main };
	};
	const texts = (lines: RunLogLine[]) => lines.map((l) => l.text);

	it("只返回正文含关键字的行（不区分大小写、纯子串），limit 数的是匹配；与级别、节点组合时先按那些条件筛", async () => {
		const { runId, main } = await grepped();
		expect(texts((await page(runId, query({ limit: 1000, grep: "error" }))).lines)).toEqual([
			"ERROR: db down",
			"Error: timeout",
			"sub error again",
		]);
		// 大小写不同的写法都能搜到；关键字是纯子串，不是正则（`.` 按字面比）。
		expect(texts((await page(runId, query({ limit: 1000, grep: "ErRoR" }))).lines)).toEqual([
			"ERROR: db down",
			"Error: timeout",
			"sub error again",
		]);
		expect(texts((await page(runId, query({ limit: 1000, grep: "e.*r" }))).lines)).toEqual([]);
		// limit 数的是匹配：取最新的两个匹配。
		expect(texts((await page(runId, query({ limit: 2, grep: "error" }))).lines)).toEqual([
			"Error: timeout",
			"sub error again",
		]);
		// 与级别组合：只剩 error 级别的那一行。
		expect(
			texts((await page(runId, query({ limit: 1000, grep: "error", level: "error" }))).lines),
		).toEqual(["ERROR: db down"]);
		// 与节点组合：只剩 z。
		const scope = encodeRunLogScope([{ chain_instance_id: main, node_id: "z" }]);
		expect(
			texts((await page(runId, query({ limit: 1000, grep: "error", nodes: scope }))).lines),
		).toEqual(["Error: timeout"]);
		// 没有匹配：空页，读到了开头。
		expect(await page(runId, query({ limit: 1000, grep: "no such line" }))).toMatchObject({
			lines: [],
			reached_start: true,
		});
	});

	it("每个匹配带上前后各几行上下文，按合并顺序取；相邻匹配的上下文不重复，翻页时也不重复", async () => {
		const { runId } = await grepped();
		// 最新的两个匹配是 4s 的 z「Error: timeout」和 4.5s 的 s「sub error again」，合并顺序上相邻：
		// 上下文合起来是 3.5s..5.5s 的四行，同一个匹配的上下文不会出现两次。
		const latest = await page(runId, query({ limit: 2, grep: "error", context: 1 }));
		expect(texts(latest.lines)).toEqual(["sub retry", "Error: timeout", "sub error again", "done"]);
		expect(latest.reached_start).toBe(false);

		const older = await page(
			runId,
			query({ limit: 2, grep: "error", context: 1, before: latest.before }),
		);
		// 剩下的一个匹配是 2.5s 的「ERROR: db down」，前后各一行；它之后那一行「retry 1」不在这一页里
		// （它在上一页的最前面，不重复出现）。
		expect(texts(older.lines)).toEqual(["Connecting to database", "ERROR: db down", "retry 1"]);
		expect(older.reached_start).toBe(true);

		expect(texts([...older.lines, ...latest.lines])).toEqual([
			"Connecting to database",
			"ERROR: db down",
			"retry 1",
			"sub retry",
			"Error: timeout",
			"sub error again",
			"done",
		]);
	});

	it("用 before 从新到旧、再用 after 接回最新：每个匹配恰好一次，页边界上的上下文不多不少地按规则带出", async () => {
		const { runId } = await grepped();
		const all = await page(runId, query({ limit: 1000, grep: "error", context: 1 }));
		const pages = await pagesToStart(runId, 1, undefined, { grep: "error", context: "1" });
		expect(pages.map((p) => p.reached_start)).toEqual([false, false, true]);
		expect(pages.slice(0, -1).every((p) => p.lines.length > 0)).toBe(true);
		// 页边界上的上下文可能少几行，但每个匹配恰好出现一次，合起来与一次读出全部时相同。
		expect(texts(joined(pages))).toEqual(texts(all.lines));
		expect(new Set(joined(pages).map((l) => `${l.task_id}:${l.seq}`)).size).toBe(7);

		// 从最早一页的 after 往后接：只拿这一页之后的行（每页 limit=1 个匹配）。
		const earliest = pages.at(-1) as RunLogPage;
		const forward = [
			...earliest.lines,
			...(await linesAfter(runId, earliest.after, 1, { grep: "error", context: "1" })),
		];
		expect(texts(forward)).toEqual(texts(all.lines));
	});

	it("稀有键字、单次扫描量用完时：页可以是空的但没读到开头，用 before 接着读，游标每次都往前走", async () => {
		// 每行约 150 字节，两个任务各分到 600 字节：一次每个任务只扫得过几行。
		const { a, b, runId } = await setup({ logScanBytes: 1_200 });
		const z1 = await a.nextAssign();
		const s = await b.nextAssign();
		a.logs(z1, [
			line(a, 1, 1_000, "z1 the only match"),
			...Array.from({ length: 19 }, (_, i) => line(a, i + 2, 2_000 + i * 1_000, `z1 ${i + 2}`)),
		]);
		b.logs(
			s,
			Array.from({ length: 20 }, (_, i) => line(b, i + 1, 1_500 + i * 1_000, `s ${i + 1}`)),
		);
		await ownLines(z1, 20);
		await ownLines(s, 20);

		const extra = { grep: "only match" };
		const pages = await pagesToStart(runId, 50, undefined, extra);
		expect(pages.length).toBeGreaterThan(2);
		const first = pages[0] as RunLogPage;
		expect(first.lines).toEqual([]);
		expect(first.reached_start).toBe(false);
		// 每一页的 before 都与它请求时用的不同：不会原地打转。
		const cursors = pages.map((p) => p.before);
		expect(new Set(cursors).size).toBe(cursors.length);
		expect(texts(joined(pages))).toEqual(["z1 the only match"]);
		expect(pages.at(-1)?.reached_start).toBe(true);

		const earliest = pages.at(-1) as RunLogPage;
		expect(texts(await linesAfter(runId, earliest.after, 50, extra))).toEqual([]);
	});

	it("关键字或上下文参数不合法时 400：context 不能单独给，grep 最长 200 个字符", async () => {
		const { runId } = await grepped();
		for (const bad of ["context=2", `grep=${"x".repeat(201)}`, "grep=a&context=21"]) {
			const res = await cp.fetch(`/runs/${runId}/logs?${bad}`);
			expect(res.status, bad).toBe(400);
			expect(await res.json(), bad).toMatchObject({ error: { code: "invalid_request" } });
		}
	});
});
