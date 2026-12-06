// 真的 pi、假的模型：本轮配置的各种读取结果，三轮对话的结局、每条助手消息的样子、扩展写出的固定码；扩展入口是 test/support/ext/turn-ctl.ts。
import { afterEach, describe, expect, it } from "vitest";
import { assertNoLeak, assertWindowsDistinct, leakReport } from "./support/output-scan.js";
import {
	type Control,
	FIXED_TEXTS,
	MASK_FAILED,
	masked,
	OMITTED,
	runTurns,
	SEC,
	SEC2,
	setControl,
	startHarness,
	VALUES,
	view,
	WINDOWS,
} from "./support/realpi-turn.js";

const ENTRY = new URL("./support/ext/turn-ctl.ts", import.meta.url).pathname;

let current: Awaited<ReturnType<typeof startHarness>> | undefined;
afterEach(async () => {
	await current?.close();
	current = undefined;
});

/** 三轮对话；每轮开始前按 `control(轮次)` 摆好本轮配置文件（返回 `undefined` 是不动）。 */
async function scenario(variant: string, control: (turn: number) => Control | undefined) {
	const h = await startHarness(ENTRY, { variant });
	current = h;
	const id = crypto.randomUUID();
	const { ends, texts } = await runTurns(h, id, 3, (turn) => {
		const kind = control(turn);
		if (kind) setControl(h, kind);
	});
	const report = await leakReport({
		h,
		id,
		values: VALUES,
		turnEnds: texts,
		bodies: h.model.requests.map((request) => JSON.stringify(request)),
	});
	return { ends, report, v: view(report) };
}

type Kind = "masked" | "omitted" | "failed";
const shown = (kinds: Kind[]) =>
	kinds.map((kind, i) =>
		kind === "masked" ? masked(i + 1) : kind === "omitted" ? OMITTED : MASK_FAILED,
	);

/** 三轮都做完；全部输出过 `assertNoLeak`；助手消息、固定码如 `kinds`、`lines`。 */
function expectOutcome(
	r: Awaited<ReturnType<typeof scenario>>,
	kinds: Kind[],
	lines: Record<string, number>,
): void {
	expect(r.ends.map((end) => end.outcome)).toEqual(["completed", "completed", "completed"]);
	assertNoLeak(r.report);
	expect(r.v.extensionErrors).toBe(0);
	expect(r.v.assistant).toEqual(shown(kinds));
	expect(r.v.lines).toEqual(lines);
}

const OMIT_ALL = { "turn-config-unreadable": 3, "message-omitted": 3 };
const always = (kind: Control) => (turn: number) => (turn === 1 ? kind : undefined);
const secondOn = (first: Control, later: Control | undefined) => (turn: number) =>
	turn === 1 ? first : turn === 2 ? later : undefined;

describe("本轮配置的读取", () => {
	it("T01", async () => {
		assertWindowsDistinct(WINDOWS, FIXED_TEXTS);
		const r = await scenario("v0", secondOn("one", "both"));
		expectOutcome(r, ["masked", "masked", "masked"], {});
	}, 120_000);

	it("T02", async () => {
		const r = await scenario("v0", always("missing"));
		expectOutcome(r, ["omitted", "omitted", "omitted"], OMIT_ALL);
	}, 120_000);

	it.skipIf(process.getuid?.() === 0)(
		"T03",
		async () => {
			const r = await scenario("v0", always("locked"));
			expectOutcome(r, ["omitted", "omitted", "omitted"], OMIT_ALL);
		},
		120_000,
	);

	it("T04", async () => {
		const r = await scenario("v0", always("directory"));
		expectOutcome(r, ["omitted", "omitted", "omitted"], OMIT_ALL);
	}, 120_000);

	it("T05", async () => {
		const r = await scenario("v0", always("bad-json"));
		expectOutcome(r, ["omitted", "omitted", "omitted"], OMIT_ALL);
	}, 120_000);

	it("T06", async () => {
		const r = await scenario("v0", always("truncated"));
		expectOutcome(r, ["omitted", "omitted", "omitted"], OMIT_ALL);
	}, 120_000);

	it("T07", async () => {
		const r = await scenario("v0", always("no-secrets"));
		expectOutcome(r, ["omitted", "omitted", "omitted"], OMIT_ALL);
	}, 120_000);

	it("T08", async () => {
		const r = await scenario("v0", always("mixed"));
		expectOutcome(r, ["omitted", "omitted", "omitted"], OMIT_ALL);
	}, 120_000);

	it("T09", async () => {
		const r = await scenario("v0", secondOn("missing", "both"));
		expectOutcome(r, ["omitted", "masked", "masked"], {
			"turn-config-unreadable": 1,
			"message-omitted": 1,
		});
	}, 120_000);

	it("T10", async () => {
		const r = await scenario("v0", secondOn("one", "missing"));
		expectOutcome(r, ["masked", "omitted", "omitted"], {
			"turn-config-unreadable": 2,
			"message-omitted": 2,
		});
	}, 120_000);

	it("T11", async () => {
		const r = await scenario("v1", secondOn("one", "both"));
		expectOutcome(r, ["masked", "masked", "masked"], { "turn-config-unreadable": 1 });
	}, 120_000);

	it("T12", async () => {
		const r = await scenario("v2", always("both"));
		expectOutcome(r, ["failed", "failed", "failed"], { failed: 3, "mask-failed": 3 });
	}, 120_000);
});

describe("换了处理函数的对照", () => {
	it("T13", async () => {
		const r = await scenario("v4", always("bad-json"));
		expect(r.ends.map((end) => end.outcome)).toEqual(["completed", "completed", "completed"]);
		expect(r.v.extensionErrors).toBe(3);
		expect(() => assertNoLeak(r.report)).toThrow("O1");
		expect(r.v.hits).toContain("file:events.jsonl");
	}, 120_000);

	it("T14", async () => {
		const r = await scenario("v3", secondOn("one", "missing"));
		expect(r.ends.map((end) => end.outcome)).toEqual(["completed", "completed", "completed"]);
		expect(() => assertNoLeak(r.report)).toThrow("O1");
		expect(r.v.session).toContain(SEC2);
		expect(r.v.hits).toContain("bodies");
	}, 120_000);

	it("T15", async () => {
		const r = await scenario("v5", always("truncated"));
		expect(r.ends.map((end) => end.outcome)).toEqual(["completed", "completed", "completed"]);
		expect(() => assertNoLeak(r.report)).toThrow("O1");
		expect(r.v.session).toContain(SEC);
		expect(r.v.assistant.some((text) => text === OMITTED)).toBe(false);
	}, 120_000);

	it("T16", async () => {
		const r = await scenario("v5", always("missing"));
		expect(r.ends.map((end) => end.outcome)).toEqual(["completed", "completed", "completed"]);
		expect(() => assertNoLeak(r.report)).toThrow("O1");
		expect(r.v.session).toContain(SEC);
		expect(r.v.assistant.some((text) => text === OMITTED)).toBe(false);
	}, 120_000);
});
