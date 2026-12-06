// 真的 pi、假的上游：压缩和分支摘要的处理函数在真 pi 里的行为。
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertNoLeak } from "./support/output-scan.js";
import {
	HDR,
	isCompaction,
	isListedLeaf,
	KEY,
	MARK,
	nonMessageLeaves,
	type RunResult,
	type RunSpec,
	runScenario,
	type Upstream,
	type UpstreamRequest,
} from "./support/realpi-compact.js";

const ext = (name: string) => join(import.meta.dirname, "support", "ext", `${name}.ts`);

/** 上游的摘要回复里带着这些值。 */
const echoValues =
	(...values: string[]) =>
	(upstream: Upstream) => {
		upstream.summaryText = `## Goal\n${MARK} 值 ${values.join("，")}\n## Done\n无`;
	};

const CONFIG: RunSpec = {
	variant: "env",
	maxTurns: 10,
	untilCompaction: true,
	restart: true,
	configure: echoValues(KEY, HDR),
};

/** 只有模型密钥是登记的值的写法。 */
const keyOnly = (variant: RunSpec["variant"]): RunSpec => ({
	...CONFIG,
	variant,
	values: [KEY],
	configure: echoValues(KEY),
});

/** 同一份运行结果在几个用例里复用。 */
const runs = new Map<string, Promise<RunResult>>();
function run(key: string, spec: RunSpec): Promise<RunResult> {
	let result = runs.get(key);
	if (!result) {
		result = runScenario(spec);
		runs.set(key, result);
	}
	return result;
}

const TIMEOUT = 300_000;
const MASKED = "******";

const STDERR_WARNING = /^Warning: No project session found with id '[0-9a-f-]+'; creating a new/;
const FIXED_LINE = /^\[sfly-extension\] [a-z:-]+$/;

/** pi 自己写的行只能是已知的那一条；扩展写的行是固定码。 */
const stderrLines = (r: RunResult) => r.stderr.split("\n").filter((line) => line !== "");
const ownLines = (r: RunResult) =>
	stderrLines(r).filter((line) => !FIXED_LINE.test(line) && !STDERR_WARNING.test(line));
const codes = (r: RunResult) =>
	stderrLines(r)
		.filter((line) => FIXED_LINE.test(line))
		.map((line) => line.replace("[sfly-extension] ", ""));

/** pi 事件文件里压缩结束的行。 */
const endLines = (r: RunResult) =>
	r.rawEvents.split("\n").filter((line) => line.includes('"type":"compaction_end"'));
const has = (text: string, ...values: string[]) => values.some((value) => text.includes(value));
const authOf = (request: UpstreamRequest | undefined) => ({
	authorization: request?.headers.authorization,
	extra: request?.headers["x-extra"],
	agent: request?.headers["user-agent"],
});
const compactions = (r: RunResult) => r.entries.filter(isCompaction);
const completed = (r: RunResult) => r.turns.every((t) => t.outcome === "completed");

/** 会话文件里 `compaction` 条目的内容：摘要和附带数据都只有安全的文字。 */
function expectMasked(r: RunResult, code: string, values: string[] = [KEY, HDR]) {
	const found = compactions(r);
	expect(found.length, code).toBeGreaterThan(0);
	for (const entry of found) {
		expect(entry.fromHook, code).toBe(true);
		expect(String(entry.summary), code).toContain(MARK);
		expect(String(entry.summary), code).toContain(MASKED);
		expect(has(JSON.stringify(entry), ...values), code).toBe(false);
	}
	expect(has(r.text, ...values), code).toBe(false);
}

/** 重启后同一个会话的下一轮：模型收到的第一个请求带着摘要。 */
function expectCarried(r: RunResult, code: string) {
	expect(r.restarted?.end.outcome, code).toBe("completed");
	const body = JSON.stringify(r.restarted?.first?.body ?? "");
	expect(body, code).toContain(MARK);
	expect(body, code).toContain(MASKED);
	expect(has(body, KEY, HDR), code).toBe(false);
	expect(r.hasBroken, code).toBe(false);
	expect(
		r.notices.filter((n) => (n as { kind: string }).kind !== "compaction"),
		code,
	).toEqual([]);
}

/** 摘要请求带的认证头和同一会话的普通请求逐项相同。 */
function expectSameAuth(r: RunResult, code: string) {
	const summary = authOf(r.summaries.at(-1));
	expect(summary.authorization, code).toBeDefined();
	expect(summary, code).toEqual(authOf(r.normals.at(-1)));
}

/** 取消压缩之后：没有压缩条目，没有值。 */
function expectCancelled(r: RunResult, code: string) {
	expect(compactions(r), code).toHaveLength(0);
	expect(has(r.text, KEY, HDR), code).toBe(false);
	assertNoLeak(r.report);
	expect(ownLines(r), code).toEqual([]);
}

/** 保存下来的会话文件里有值（反例的前提：没有保护时值确实会写进文件）。 */
const leaks = (r: RunResult) => has(r.text, KEY, HDR);

describe("压缩：模型文件里凭据的写法", () => {
	const spec = CONFIG;

	it(
		"场景 C00",
		async () => {
			const r = await run("control", {
				...CONFIG,
				values: [KEY, HDR],
				env: { key: "zq-control-value-0001", header: "zq-control-value-0002" },
				configure: undefined,
				restart: false,
			});
			expect(compactions(r), "C00").toHaveLength(1);
			assertNoLeak(r.report);
		},
		TIMEOUT,
	);

	it(
		"场景 C01",
		async () => {
			expectMasked(await run("env", spec), "C01");
		},
		TIMEOUT,
	);

	it(
		"场景 C02",
		async () => {
			const r = await run("env", spec);
			expectSameAuth(r, "C02");
			expect(authOf(r.summaries.at(-1)).authorization, "C02").toBe(`Bearer ${KEY}`);
			expect(authOf(r.summaries.at(-1)).extra, "C02").toBe(HDR);
		},
		TIMEOUT,
	);

	it(
		"场景 C03",
		async () => {
			expectCarried(await run("env", spec), "C03");
		},
		TIMEOUT,
	);

	it(
		"场景 C04",
		async () => {
			const r = await run("env", spec);
			assertNoLeak(r.report);
			expect(ownLines(r), "C04").toEqual([]);
			expect(codes(r), "C04").toEqual([]);
			expect(completed(r), "C04").toBe(true);
		},
		TIMEOUT,
	);

	it(
		"场景 C05",
		async () => {
			const r = await run("env", spec);
			const unlisted = nonMessageLeaves(r.entries).filter((path) => !isListedLeaf(path));
			expect(unlisted, "C05").toEqual([]);
			expect(nonMessageLeaves(r.entries).length, "C05").toBeGreaterThan(0);
		},
		TIMEOUT,
	);

	it(
		"场景 C06",
		async () => {
			const r = await run("literal", keyOnly("literal"));
			expectMasked(r, "C06", [KEY]);
			expectSameAuth(r, "C06");
			expectCarried(r, "C06");
			assertNoLeak(r.report);
		},
		TIMEOUT,
	);

	it(
		"场景 C07",
		async () => {
			const r = await run("header", keyOnly("header"));
			expectMasked(r, "C07", [KEY]);
			expectSameAuth(r, "C07");
			expectCarried(r, "C07");
			assertNoLeak(r.report);
		},
		TIMEOUT,
	);

	it(
		"场景 C08",
		async () => {
			const r = await run("reasoning", { ...spec, variant: "reasoning" });
			expectMasked(r, "C08");
			expectSameAuth(r, "C08");
			expectCarried(r, "C08");
			assertNoLeak(r.report);
		},
		TIMEOUT,
	);
});

describe("压缩：触发和失败", () => {
	const failure = (upstream: Upstream) => {
		upstream.summaryFailure = {
			status: 500,
			body: JSON.stringify({ error: { message: `upstream boom ${KEY}` } }),
		};
	};
	const RAW = ["upstream boom", "injected"];

	it(
		"场景 C09",
		async () => {
			const r = await run("overflow", {
				...CONFIG,
				configure: (u) => {
					echoValues(KEY, HDR)(u);
					u.overflowAt = 5;
				},
			});
			expectMasked(r, "C09");
			expectSameAuth(r, "C09");
			expectCarried(r, "C09");
			expect(r.rawEvents, "C09").toContain('"reason":"overflow"');
			assertNoLeak(r.report);
		},
		TIMEOUT,
	);

	it(
		"场景 C10",
		async () => {
			const r = await run("summary-failure", {
				...CONFIG,
				restart: false,
				untilCompaction: false,
				maxTurns: 8,
				configure: failure,
				rawErrors: RAW,
			});
			expect(r.summaries.length, "C10").toBeGreaterThan(1);
			expectCancelled(r, "C10");
			expect(completed(r), "C10").toBe(true);
			expect(new Set(codes(r)), "C10").toEqual(new Set(["failed"]));
			expect(endLines(r).length, "C10").toBeGreaterThan(0);
			expect(
				endLines(r).every((line) => line.includes('"aborted":true')),
				"C10",
			).toBe(true);
			expect(
				r.report.targets.filter((t) => t.raw.length > 0),
				"C10",
			).toEqual([]);
		},
		TIMEOUT,
	);

	it(
		"场景 C11",
		async () => {
			const r = await run("overflow-failure", {
				...CONFIG,
				restart: false,
				untilCompaction: false,
				maxTurns: 8,
				configure: (u) => {
					failure(u);
					u.overflowAt = 5;
				},
				rawErrors: RAW,
			});
			const unavailable = r.turns.filter((t) => t.outcome === "model_unavailable");
			expect(unavailable, "C11").toHaveLength(1);
			expect(JSON.stringify(unavailable), "C11").toContain("对话太长");
			expect(r.rawEvents, "C11").toContain('"reason":"overflow"');
			expectCancelled(r, "C11");
			expect(
				r.report.targets.filter((t) => t.raw.length > 0),
				"C11",
			).toEqual([]);
		},
		TIMEOUT,
	);

	it(
		"场景 C12",
		async () => {
			const r = await run("virtual", {
				...CONFIG,
				variant: "virtual",
				restart: false,
				untilCompaction: false,
				maxTurns: 3,
			});
			expect(
				r.turns.map((t) => t.outcome),
				"C12",
			).toEqual(["model_unavailable", "model_unavailable", "model_unavailable"]);
			expect(r.requests, "C12").toHaveLength(0);
			expectCancelled(r, "C12");
		},
		TIMEOUT,
	);

	it(
		"场景 C13",
		async () => {
			const r = await run("virtual-open", {
				...CONFIG,
				variant: "virtual",
				noGate: true,
				restart: false,
				untilCompaction: false,
				maxTurns: 3,
			});
			expect(
				r.turns.map((t) => t.outcome),
				"C13",
			).toEqual(["model_unavailable", "model_unavailable", "model_unavailable"]);
			expect(r.requests, "C13").toHaveLength(0);
			expectCancelled(r, "C13");
		},
		TIMEOUT,
	);
});

describe("压缩：处理函数内部的故障", () => {
	const RAW = ["injected"];
	const faulty = (name: string, extra: Partial<RunSpec> = {}): RunSpec => ({
		...CONFIG,
		extensionEntry: ext(name),
		restart: false,
		rawErrors: RAW,
		...extra,
	});
	const noRaw = (r: RunResult) => r.report.targets.filter((t) => t.raw.length > 0);

	it(
		"场景 C14",
		async () => {
			const r = await run("C14", faulty("C14", { untilCompaction: false, maxTurns: 8 }));
			expect(r.summaries, "C14").toHaveLength(0);
			expectCancelled(r, "C14");
			expect(completed(r), "C14").toBe(true);
			expect(new Set(codes(r)), "C14").toEqual(new Set(["failed"]));
			expect(noRaw(r), "C14").toEqual([]);
		},
		TIMEOUT,
	);

	it(
		"场景 C15",
		async () => {
			const r = await run("C15", faulty("C15", { untilCompaction: false, maxTurns: 8 }));
			expect(r.summaries.length, "C15").toBeGreaterThan(0);
			expectCancelled(r, "C15");
			expect(completed(r), "C15").toBe(true);
			expect(new Set(codes(r)), "C15").toEqual(new Set(["failed"]));
			expect(noRaw(r), "C15").toEqual([]);
		},
		TIMEOUT,
	);

	it(
		"场景 C16",
		async () => {
			const r = await run("C16", faulty("C16", { configure: undefined }));
			expect(r.summaries, "C16").toHaveLength(0);
			const found = compactions(r);
			expect(found.length, "C16").toBeGreaterThan(0);
			for (const entry of found) {
				expect(entry.fromHook, "C16").toBe(true);
				expect(entry.summary, "C16").toBe(`## Goal\n${MARK} ${MASKED} ${MASKED}`);
				expect(entry.details, "C16").toEqual({
					readFiles: [`/work/${MASKED}`],
					modifiedFiles: [MASKED],
					[MASKED]: MASKED,
				});
			}
			assertNoLeak(r.report);
		},
		TIMEOUT,
	);

	it(
		"场景 C17",
		async () => {
			const r = await run("C17", faulty("C17", { untilCompaction: false, maxTurns: 8 }));
			expect(r.summaries, "C17").toHaveLength(0);
			expectCancelled(r, "C17");
			expect(codes(r), "C17").toContain("config-unreadable");
			expect(noRaw(r), "C17").toEqual([]);
		},
		TIMEOUT,
	);

	it(
		"场景 C18",
		async () => {
			const r = await run("C18", faulty("C18"));
			const found = compactions(r);
			expect(found.length, "C18").toBeGreaterThan(0);
			expect(
				found.every((entry) => entry.fromHook !== true),
				"C18",
			).toBe(true);
			expect(leaks(r), "C18").toBe(true);
		},
		TIMEOUT,
	);

	it(
		"场景 C19",
		async () => {
			const r = await run("C19", faulty("C19"));
			expect(
				compactions(r).every((entry) => entry.fromHook !== true),
				"C19",
			).toBe(true);
			expect(compactions(r).length, "C19").toBeGreaterThan(0);
			expect(leaks(r), "C19").toBe(true);
			expect(r.rawEvents, "C19").toContain('"type":"extension_error"');
			expect(
				r.logs.some((line) => line.includes("`session_before_compact` 处理函数抛错（原文不记）")),
				"C19",
			).toBe(true);
			expect(
				r.logs.some((line) => line.includes("injected")),
				"C19",
			).toBe(false);
		},
		TIMEOUT,
	);

	it(
		"场景 C23",
		async () => {
			const r = await run("C23", faulty("C23", { untilCompaction: false, maxTurns: 8 }));
			expect(r.summaries, "C23").toHaveLength(0);
			expectCancelled(r, "C23");
			expect(new Set(codes(r)), "C23").toEqual(new Set(["no-model"]));
		},
		TIMEOUT,
	);

	it(
		"场景 C24",
		async () => {
			const r = await run("C24", faulty("C24", { untilCompaction: false, maxTurns: 8 }));
			expect(r.summaries, "C24").toHaveLength(0);
			expectCancelled(r, "C24");
			expect(new Set(codes(r)), "C24").toEqual(new Set(["virtual-model"]));
		},
		TIMEOUT,
	);
});

describe("分支摘要", () => {
	const tree = (name: string): RunSpec => ({
		...CONFIG,
		extensionEntry: ext(name),
		restart: false,
		untilCompaction: false,
		maxTurns: 2,
		treeCommand: true,
		rawErrors: ["injected"],
	});
	const done = (r: RunResult) =>
		r.entries.find((e) => e.type === "custom" && e.customType === "tree-command-done");
	const branches = (r: RunResult) => r.entries.filter((e) => e.type === "branch_summary");

	it(
		"场景 C20",
		async () => {
			const r = await run("C20", tree("C20"));
			expect(done(r)?.data, "C20").toEqual({ cancelled: true });
			expect(branches(r), "C20").toHaveLength(0);
			expect(r.summaries, "C20").toHaveLength(0);
			expect(
				nonMessageLeaves(r.entries).some((path) => path.startsWith("branch_summary.")),
				"C20",
			).toBe(false);
			assertNoLeak(r.report);
		},
		TIMEOUT,
	);

	it(
		"场景 C21",
		async () => {
			const r = await run("C21", tree("C21"));
			expect(done(r)?.data, "C21").toEqual({ cancelled: false });
			expect(branches(r), "C21").toHaveLength(1);
			expect(leaks(r), "C21").toBe(true);
			expect(
				nonMessageLeaves(r.entries).filter((path) => !isListedLeaf(path)),
				"C21",
			).toContain("branch_summary.summary");
		},
		TIMEOUT,
	);

	it(
		"场景 C22",
		async () => {
			const r = await run("C22", tree("C22"));
			expect(branches(r), "C22").toHaveLength(1);
			expect(leaks(r), "C22").toBe(true);
			expect(r.rawEvents, "C22").toContain('"type":"extension_error"');
		},
		TIMEOUT,
	);
});
