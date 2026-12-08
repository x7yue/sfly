// Agent 直接发来的整条消息（不经测试用 Agent 的拆批）经过控制面入口：消息里的条数、字段、标签先被封顶，
// 超出的部分不会被处理、打码或写库，留下的部分照常被使用，丢弃的事实只以不带内容的说明告知。

import { LogLevel, LogSource } from "@sfly/proto";
import { ACTION_LIMITS, actionsApi, logsApi, metricsApi } from "@sfly/schema";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	HELLO_NAME_BYTES,
	HELLO_TOKEN_BYTES,
	LOG_BATCH_TEXT_BYTES,
	limitOf,
} from "../src/gateway/field-quota.js";
import { SecretSet } from "../src/logs/secrets.js";
import { ApiClient } from "./support/api-client.js";
import { captureOutput } from "./support/capture-output.js";
import { FakeAgent } from "./support/fake-agent.js";
import type { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const checked = vi.hoisted(() => ({ names: 0 }));

vi.mock("@sfly/schema", async (importOriginal) => {
	const original = await importOriginal<typeof import("@sfly/schema")>();
	return {
		...original,
		nameProblem: (...args: Parameters<typeof original.nameProblem>) => {
			checked.names += 1;
			return original.nameProblem(...args);
		},
	};
});

const ECHO = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [] },
		{ id: "a", kind: "package", package: "stub", node: "echo" },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
};
const LOAD = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "load", kind: "package", package: "bench", node: "load" },
	],
	edges: [{ from: "entry", to: "load", kind: "chain" }],
	packages: { bench: "1.0.0" },
};

/** 测试期间发给数据库的语句（文字和参数）。 */
function recordQueries() {
	const seen: Array<{ text: string; values: unknown[] }> = [];
	const original = pg.Client.prototype.query as unknown as (...args: unknown[]) => unknown;
	const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
		this: pg.Client,
		...args: unknown[]
	) {
		const [first, second] = args;
		if (typeof first === "string") {
			seen.push({ text: first, values: Array.isArray(second) ? second : [] });
		} else if (first !== null && typeof first === "object") {
			const config = first as { text?: string; values?: unknown[] };
			seen.push({ text: config.text ?? "", values: config.values ?? [] });
		}
		return original.apply(this, args);
	} as never);
	return {
		on: (table: string) => {
			const named = new RegExp(`(^|[\\s".])${table}([\\s"(]|$)`);
			return seen.filter((q) => named.test(q.text));
		},
		stop: () => spy.mockRestore(),
	};
}

/** 一条语句送出去的全部内容：语句文字和参数。 */
const sent = (query: { text: string; values: unknown[] }): string[] => [
	query.text,
	...query.values.map((v) => (typeof v === "string" ? v : JSON.stringify(v))),
];

describe("整条原始消息经过控制面入口", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	let output: ReturnType<typeof captureOutput>;

	beforeEach(async () => {
		output = captureOutput();
		cp = await startTestControlPlane({ logger: true });
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		await publishPackage(cp, "bench", "1.0.0", {
			load: {
				outputs: [],
				metrics: [{ name: "conn_tps", unit: "req/s", kind: "gauge", labels: ["host"] }],
			},
		});
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 }, { clock: cp.clock });
	});
	afterEach(async () => {
		output.restore();
		await agent.disconnect();
		await cp.close();
	});

	const start = async (doc: unknown) => {
		const runId = await api.triggerOk(await api.orchestrationWith(doc));
		return { runId, task: await agent.nextAssign() };
	};
	const notes = () => output.lines().filter((line) => line.includes("Agent agent-a："));
	const nowMs = () => cp.clock.now().getTime();
	const actionPage = async (taskId: string, before?: string) => {
		const res = await cp.fetch(
			`/tasks/${taskId}/actions${before ? `?before=${encodeURIComponent(before)}` : ""}`,
		);
		return actionsApi.page.response.parse(await res.json());
	};
	const allActions = async (taskId: string) => {
		const found: Array<Awaited<ReturnType<typeof actionPage>>["actions"][number]> = [];
		let before: string | null | undefined;
		do {
			const page = await actionPage(taskId, before ?? undefined);
			found.push(...page.actions);
			before = page.before;
		} while (before);
		return found;
	};
	const summary = async (runId: string) =>
		metricsApi.summary.response.parse(
			await (await cp.fetch(`/runs/${runId}/metrics/summary`)).json(),
		).tasks[0];

	describe("动作", () => {
		const FLOOD = 20_000;
		const flood = (): Record<string, string> =>
			Object.fromEntries(
				Array.from({ length: FLOOD }, (_, i) => [
					`flood-key-${i}`,
					`flood-value-${i}`.padEnd(300, "v"),
				]),
			);
		const keptKeys = Array.from({ length: ACTION_LIMITS.fields }, (_, i) => `flood-key-${i}`);

		it("字段多得离谱的一批：每个事件只处理允许个数的字段，写库的内容和读到的字段都在上限以内", async () => {
			const { task } = await start(ECHO);
			const at = nowMs();
			const masking = vi.spyOn(SecretSet.prototype, "maskClipped");
			const queries = recordQueries();
			try {
				agent.send({
					case: "actions",
					value: {
						taskId: task.taskId,
						attempt: task.attempt,
						events: [
							agent.actionStart(1, "login", at, { fields: flood() }),
							agent.actionMark(2, "mark", at + 1, { fields: flood() }),
							agent.actionEnd(1, "success", at + 2, { fields: flood() }),
						],
					},
				});
				await agent.sync();
				const texts = masking.mock.calls.map(([text]) => text);
				const fieldCount = ACTION_LIMITS.fields;
				// 名称各一次，字段的键和值各一次，只算允许个数以内的。
				expect(texts.length).toBeLessThanOrEqual(2 + 3 * 2 * fieldCount);
				expect(texts.filter((t) => /flood-(key|value)-\d+/.test(t))).toHaveLength(
					3 * 2 * fieldCount,
				);
				for (const text of texts) {
					const index = /flood-(?:key|value)-(\d+)/.exec(text)?.[1];
					if (index !== undefined) expect(Number(index)).toBeLessThan(fieldCount);
				}
				const params = queries.on("task_actions").flatMap(sent);
				expect(params.length).toBeGreaterThan(0);
				for (const param of params) {
					expect(param).not.toMatch(new RegExp(`flood-(key|value)-(${fieldCount}|[1-9]\\d{1})`));
				}
				expect(params.reduce((sum, p) => sum + Buffer.byteLength(p), 0)).toBeLessThan(64 * 1024);
			} finally {
				masking.mockRestore();
				queries.stop();
			}
			const stored = await allActions(task.taskId);
			expect(stored.map((a) => a.name).sort()).toEqual(["login", "mark"]);
			for (const action of stored) expect(Object.keys(action.fields)).toEqual(keptKeys);
			expect(agent.ended).toBe(false);
		});

		it("事件多到收不下的一批：只收前面的事件，写一行不含内容的说明，限频照其他说明", async () => {
			const { task } = await start(ECHO);
			const at = nowMs();
			const max = limitOf("ActionBatch.events");
			const batch = () => ({
				taskId: task.taskId,
				attempt: task.attempt,
				events: Array.from({ length: max + 3 }, (_, i) =>
					agent.actionMark(i + 1, `hidden-name-${i}`, at),
				),
			});
			agent.send({ case: "actions", value: batch() });
			await agent.sync();
			expect(notes()).toEqual([
				"sfly: 项目 default 的 Agent agent-a：动作事件超过上限，多出的已丢弃",
			]);
			expect(output.text()).not.toContain("hidden");
			expect(output.text()).not.toContain(task.taskId);

			const stored = await allActions(task.taskId);
			expect(stored).toHaveLength(max);
			expect(stored.map((a) => a.name)).not.toContain(`hidden-name-${max}`);
			expect(stored.map((a) => a.name)).toContain(`hidden-name-${max - 1}`);

			agent.send({ case: "actions", value: batch() });
			await agent.sync();
			expect(notes()).toHaveLength(1);
			(cp.clock as ManualClock).advance(10_000);
			agent.send({ case: "actions", value: batch() });
			await agent.sync();
			expect(notes().at(-1)).toBe(
				"sfly: 项目 default 的 Agent agent-a：动作事件超过上限，多出的已丢弃（之前还有 1 次没有写）",
			);
			expect(agent.ended).toBe(false);
		});
	});

	describe("指标", () => {
		const base = () => ({
			timeUnixS: BigInt(Math.floor(nowMs() / 1000)),
			value: 1,
			min: 1,
			max: 1,
		});

		it("标签多得离谱的点：整个丢弃，不打码、不写库，只计入丢点数，同一批里正常的点照常收下", async () => {
			const { runId, task } = await start(LOAD);
			const flood = Object.fromEntries(
				Array.from({ length: 20_000 }, (_, i) => [`flood-key-${i}`, `flood-value-${i}`]),
			);
			const masking = vi.spyOn(SecretSet.prototype, "mask");
			const queries = recordQueries();
			try {
				agent.send({
					case: "metrics",
					value: {
						taskId: task.taskId,
						attempt: task.attempt,
						points: [
							{ name: "conn_tps", labels: { host: "db1" }, ...base() },
							{ name: "conn_tps", labels: flood, ...base() },
							{ name: "conn_tps", labels: { host: "db2" }, ...base() },
						],
					},
				});
				await agent.sync();
				await agent.succeed(task);
				const texts = masking.mock.calls.map(([text]) => text);
				expect(texts.filter((t) => t.startsWith("flood-"))).toEqual([]);
				expect(texts).toEqual(expect.arrayContaining(["db1", "db2"]));
				const written = ["metric_series", "metric_segments"].flatMap((table) =>
					queries.on(table).flatMap(sent),
				);
				expect(written.length).toBeGreaterThan(0);
				for (const param of written) expect(param).not.toContain("flood-");
			} finally {
				masking.mockRestore();
				queries.stop();
			}
			const only = await summary(runId);
			expect(only?.metrics.map((m) => m.labels)).toEqual([{ host: "db1" }, { host: "db2" }]);
			expect(only?.dropped_points).toBe(1);
			expect(agent.ended).toBe(false);
		});

		it("点数多到收不下的一批：只收前面的点，多出的计入丢点数", async () => {
			const { runId, task } = await start(LOAD);
			const max = limitOf("MetricBatch.points");
			const total = max + 7;
			const from = nowMs() - total * 1000;
			agent.send({
				case: "metrics",
				value: {
					taskId: task.taskId,
					attempt: task.attempt,
					points: Array.from({ length: total }, (_, i) => ({
						name: "conn_tps",
						labels: { host: "db1" },
						timeUnixS: BigInt(Math.floor(from / 1000) + i),
						monotonicMs: agent.monotonicAt(from + i * 1000),
						value: i,
						min: i,
						max: i,
					})),
				},
			});
			await agent.sync();
			await agent.succeed(task);
			const only = await summary(runId);
			expect(only?.metrics.map((m) => m.points)).toEqual([max]);
			expect(only?.dropped_points).toBe(7);
			expect(agent.ended).toBe(false);
		});
	});

	describe("日志", () => {
		const batch = (task: { taskId: string; attempt: number }, from: number, count: number) => ({
			taskId: task.taskId,
			attempt: task.attempt,
			lines: Array.from({ length: count }, (_, i) => ({
				seq: BigInt(from + i),
				timeUnixMs: BigInt(Date.UTC(2026, 0, 1)),
				source: LogSource.STDOUT,
				level: LogLevel.INFO,
				text: `line-${from + i}`,
			})),
		});
		const page = async (taskId: string, query: string) =>
			logsApi.page.response.parse(await (await cp.fetch(`/tasks/${taskId}/logs?${query}`)).json());

		it("行数多到收不下的两批：每一批各只收前面的行，各自后面接一行不含内容的说明", async () => {
			const { task } = await start(ECHO);
			const max = limitOf("LogBatch.lines");
			agent.send({ case: "logs", value: batch(task, 1, 3 * max) });
			agent.send({ case: "logs", value: batch(task, 3 * max + 1, 3 * max) });
			await agent.sync();

			const system = (await page(task.taskId, "source=system")).lines;
			expect(system.map((l) => l.level)).toEqual(["warn", "warn"]);
			for (const line of system) expect(line.text).not.toContain("line-");
			const newest = await page(task.taskId, "source=stdout&limit=1000");
			const oldest = await page(task.taskId, `source=stdout&limit=1000&before=${newest.start}`);
			const texts = (lines: typeof newest.lines) => lines.map((l) => l.text);
			expect(texts(newest.lines)).toEqual(
				Array.from({ length: max }, (_, i) => `line-${3 * max + 1 + i}`),
			);
			expect(texts(oldest.lines)).toEqual(Array.from({ length: max }, (_, i) => `line-${1 + i}`));
			expect(agent.ended).toBe(false);
		});

		it("接近上限的一整批大行：只收前面的行，后面接一行不含内容的说明", async () => {
			const { task } = await start(ECHO);
			const size = 64 * 1024;
			const marker = "unique-large-line-";
			const lines = Array.from({ length: 1000 }, (_, i) => ({
				seq: BigInt(i + 1),
				timeUnixMs: BigInt(Date.UTC(2026, 0, 1)),
				source: LogSource.STDOUT,
				level: LogLevel.INFO,
				text: `${marker}${String(i).padStart(4, "0")}${"x".repeat(size - marker.length - 4)}`,
			}));
			agent.send({ case: "logs", value: { taskId: task.taskId, attempt: task.attempt, lines } });
			await agent.sync();

			const kept = LOG_BATCH_TEXT_BYTES / size;
			const system = (await page(task.taskId, "source=system")).lines;
			expect(system).toHaveLength(1);
			expect(system[0]?.level).toBe("warn");
			expect(system[0]?.text).not.toContain(marker);
			const stdout = await page(task.taskId, "source=stdout&limit=1000");
			expect(stdout.lines).toHaveLength(kept);
			expect(stdout.lines[0]?.text.startsWith(`${marker}0000`)).toBe(true);
			expect(agent.ended).toBe(false);
		}, 120_000);
	});
});

describe("握手里由网关拒绝的字段", () => {
	let cp: TestControlPlane;

	beforeEach(async () => {
		cp = await startTestControlPlane();
	});
	afterEach(async () => {
		await cp.close();
	});

	const rejected = (hello: Parameters<typeof FakeAgent.connect>[1]) =>
		FakeAgent.connect(cp.grpcUrl, hello).then(
			() => undefined,
			(caught: unknown) => caught as Error,
		);

	it("太长的名称拒绝连接，报错里没有名称", async () => {
		const name = "n".repeat(HELLO_NAME_BYTES + 1);
		const before = checked.names;
		await rejected({ name: "bad name!", token: "" });
		const forShortName = checked.names - before;
		const error = await rejected({ name, token: "" });
		expect(error).toBeInstanceOf(Error);
		expect(error?.message).toContain("Hello.name 不合格");
		expect(error?.message).not.toContain(name);
		expect(checked.names - before - forShortName).toBe(forShortName - 1);
	});

	it("太长的凭据拒绝连接，报错里没有凭据", async () => {
		const token = "t".repeat(HELLO_TOKEN_BYTES + 1);
		const error = await rejected({ name: "agent-a", token });
		expect(error).toBeInstanceOf(Error);
		expect(error?.message).toContain("invalid agent token");
		expect(error?.message).not.toContain(token);
	});
});
