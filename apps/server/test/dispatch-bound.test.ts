import { UTF8_CHUNK_UNITS } from "@sfly/schema";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_DISPATCH_LIMITS, POST_PASSES } from "../src/engine/dispatch-limits.js";
import { REF_P, sinkDocument } from "./support/assign-size-fixture.js";
import { connectPreparing, PARAMS, type Rig, startRig } from "./support/dispatch-fixture.js";
import { eventually } from "./support/eventually.js";
import type { FakeAgent } from "./support/fake-agent.js";

const measure = process.env.SFLY_MEASURE_LOCK === "1";
const MESSAGE_BYTES = measure ? DEFAULT_DISPATCH_LIMITS.messageBytes : 200_000;
const ITEMS = DEFAULT_DISPATCH_LIMITS.attempts;
const CONTENT_BYTES = DEFAULT_DISPATCH_LIMITS.contentBytes;
const DIAGNOSTIC_BYTES = measure ? DEFAULT_DISPATCH_LIMITS.diagnosticBytes : 2 * MESSAGE_BYTES;
/** 一次有界读最多超出额度的字节数（见 utf8-bytes.ts）。 */
const SLACK = 3 * (UTF8_CHUNK_UNITS + 1);
const REFS = [REF_P, REF_P, REF_P, REF_P, REF_P];

const fieldValue = (kind: "over" | "boundary") =>
	"a".repeat(
		kind === "over"
			? Math.ceil((MESSAGE_BYTES * 1.05) / REFS.length)
			: Math.floor((MESSAGE_BYTES - 3_000) / REFS.length),
	);

describe("每项都走到长度边界：派发的各项工作量有上界，另一台 Agent 的事件照常处理", () => {
	let rig: Rig;
	let worker: FakeAgent;
	let other: FakeAgent;

	afterEach(async () => {
		await worker?.disconnect();
		await other?.disconnect();
		await rig?.close();
	});

	const run = async (kind: "over" | "boundary") => {
		rig = await startRig({
			limits: measure ? {} : { messageBytes: MESSAGE_BYTES, diagnosticBytes: DIAGNOSTIC_BYTES },
		});
		worker = await connectPreparing(rig, "worker", ITEMS + 8);
		other = await connectPreparing(rig, "other", 4);
		const heavy = await rig.api.orchestrationWith(
			{ ...sinkDocument(REFS), default_agent: "worker" },
			"heavy",
		);
		const light = await rig.api.orchestrationWith(
			{ ...sinkDocument([REF_P]), default_agent: "other" },
			"light",
		);
		await other.ready();
		const timed = async () => {
			const started = performance.now();
			await rig.api.triggerOk(light, PARAMS);
			return performance.now() - started;
		};
		const idleWait = await timed();
		await other.nextAssign({ timeoutMs: 10_000 });
		const value = fieldValue(kind);
		for (let i = 0; i < ITEMS; i++) await rig.api.triggerOk(heavy, { p: value, q: "q" });

		const round = { started: 0, ended: 0 };
		let waiting: Promise<number> | undefined;
		rig.onHead.current = () => {
			if (round.started !== 0) return;
			round.started = performance.now();
			waiting = timed();
		};
		rig.onRound.current = (stats) => {
			if (round.ended === 0 && stats.agent.name === "worker") round.ended = performance.now();
		};
		await worker.ready();
		await eventually(async () => expect(round.ended).not.toBe(0), 120_000);
		const loaded = (await waiting) ?? 0;
		const first = rig.rounds.find((s) => s.agent.name === "worker");
		if (measure) {
			process.stderr.write(
				`${JSON.stringify({ kind, roundMs: Math.round(round.ended - round.started), otherWaitMs: Math.round(loaded), idleWaitMs: Math.round(idleWait), stats: first })}\n`,
			);
		}
		return first;
	};

	/** 一批里各类工作量（派发前检查、序列化前的扫描、序列化、构造消息、精确编码、诊断）都有上界。 */
	const bounds = (stats: NonNullable<Awaited<ReturnType<typeof run>>>) => {
		expect(stats.items).toBeGreaterThanOrEqual(1);
		expect(stats.items === ITEMS || stats.accountedBytes >= CONTENT_BYTES).toBe(true);
		expect(stats.accountedBytes).toBeLessThanOrEqual(CONTENT_BYTES + MESSAGE_BYTES + 1);
		expect(stats.l1Units).toBeLessThanOrEqual(stats.items * MESSAGE_BYTES);
		expect(stats.inputsScanWork).toBeLessThanOrEqual(stats.items * (2 * MESSAGE_BYTES + SLACK));
		expect(stats.stringifyChars).toBeLessThanOrEqual(stats.items * MESSAGE_BYTES);
		expect(stats.buildBytes).toBeLessThanOrEqual(stats.items * MESSAGE_BYTES);
		expect(stats.l2Bytes).toBeLessThanOrEqual(stats.items * MESSAGE_BYTES);
		expect(stats.maskUnits).toBeLessThanOrEqual(stats.items * (2 * MESSAGE_BYTES));
		expect(stats.diagnosticSpent).toBeLessThanOrEqual(DIAGNOSTIC_BYTES);
		const total =
			stats.l1Units +
			stats.inputsScanWork +
			stats.stringifyChars +
			stats.buildBytes +
			stats.l2Bytes +
			stats.maskUnits * POST_PASSES +
			stats.diagnosticSpent;
		expect(total).toBeLessThanOrEqual(
			stats.items * (6 * MESSAGE_BYTES + 2 * SLACK + 16 * MESSAGE_BYTES) + DIAGNOSTIC_BYTES,
		);
	};

	it("每项都超限：处理到项数上限，诊断扫描有界，不编码", async () => {
		const stats = await run("over");
		if (!stats) throw new Error("no round");
		bounds(stats);
		expect(stats.l2Bytes).toBe(0);
		// 输入序列化之前的有界扫描就拒绝了：没有序列化、没有构造消息、没有逐字段数大小。
		expect(stats.stringifyChars).toBe(0);
		expect(stats.buildBytes).toBe(0);
		expect(stats.l1Units).toBe(0);
		expect(stats.maskUnits).toBe(0);
		expect(stats.inputsScanWork).toBeGreaterThan(0);
		expect(stats.diagnosticSpent).toBeGreaterThan(0);
	}, 180_000);

	it("每项刚好放得下：处理到项数上限，精确编码的字节数不超过每项一条消息", async () => {
		const stats = await run("boundary");
		if (!stats) throw new Error("no round");
		bounds(stats);
		expect(stats.l2Bytes).toBeGreaterThan(stats.items * (MESSAGE_BYTES - 20_000));
		expect(stats.stringifyChars).toBeGreaterThan(stats.items * (MESSAGE_BYTES - 20_000));
		expect(stats.buildBytes).toBe(stats.l2Bytes);
		expect(stats.l1Units).toBeGreaterThan(stats.items * (MESSAGE_BYTES - 20_000));
		expect(stats.maskUnits).toBeGreaterThan(stats.items * (MESSAGE_BYTES - 20_000));
		expect(stats.diagnosticSpent).toBe(0);
	}, 180_000);
});
