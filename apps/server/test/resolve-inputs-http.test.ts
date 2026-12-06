// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { MAX_SERVER_MESSAGE_BYTES } from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { orchestration } from "./support/chains.js";
import { connectPreparing, type Rig, startRig } from "./support/dispatch-fixture.js";
import { eventually } from "./support/eventually.js";
import type { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";

// 派发结果：照常派发或以配置错误失败。

const PAD = 1_000_000;
const COPIES = 4;
const MARGIN = 64 * 1024;

const FIELDS = Array.from({ length: COPIES }, (_, i) => `f${i}`);
const pad = "p".repeat(PAD);

const sizeWith = (fill: number): number =>
	Buffer.byteLength(
		JSON.stringify({ ...Object.fromEntries(FIELDS.map((f) => [f, pad])), fill: "x".repeat(fill) }),
	);
const fillFor = (target: number): number => target - sizeWith(0);

const documentOf = (fill: number) => ({
	...orchestration(
		[
			[
				{ id: "entry", kind: "entry", params: [{ name: "pad", type: "string" }] },
				{
					id: "sink",
					kind: "package",
					package: "typed",
					node: "echo",
					inputs: {
						...Object.fromEntries(FIELDS.map((f) => [f, "${{ params.pad }}"])),
						fill: "x".repeat(fill),
					},
				},
			],
		],
		[],
	),
	default_agent: "worker",
	packages: { typed: "1.0.0" },
});

describe("派发结果", () => {
	let rig: Rig;
	let agent: FakeAgent;

	beforeEach(async () => {
		rig = await startRig();
		await publishPackage(rig.cp, "typed", "1.0.0", {
			echo: {
				outputs: ["v"],
				inputs: { properties: {}, additionalProperties: true },
			},
		});
		agent = await connectPreparing(rig, "worker", 4);
	});
	afterEach(async () => {
		await agent.disconnect();
		await rig.close();
	});

	const run = async (fill: number) => {
		const id = await rig.api.orchestrationWith(documentOf(fill), `fill-${fill}`);
		const resolvedBefore = rig.resolved.length;
		const roundsBefore = rig.rounds.length;
		const runId = await rig.api.triggerOk(id, { pad });
		await agent.ready();
		return { runId, resolvedBefore, roundsBefore };
	};

	it("照常派发", async () => {
		const { runId, resolvedBefore } = await run(fillFor(MAX_SERVER_MESSAGE_BYTES - MARGIN));
		const task = await agent.nextAssign({ timeoutMs: 60_000 });
		expect(task.runId).toBe(runId);
		const budget = rig.resolved.slice(resolvedBefore).at(-1);
		expect(budget?.used).toBe(MAX_SERVER_MESSAGE_BYTES - MARGIN);
		expect(budget?.exhausted).toBe(false);
	}, 120_000);

	it("以配置错误失败 1", async () => {
		const { runId, resolvedBefore, roundsBefore } = await run(fillFor(MAX_SERVER_MESSAGE_BYTES));
		await eventually(async () => {
			expect((await rig.api.node(runId, "sink")).status).toBe("failed");
		}, 60_000);
		expect((await rig.api.node(runId, "sink")).error?.kind).toBe("config_error");
		const budget = rig.resolved.slice(resolvedBefore).at(-1);
		expect(budget?.used).toBe(MAX_SERVER_MESSAGE_BYTES);
		expect(budget?.exhausted).toBe(false);
		expect(rig.rounds.slice(roundsBefore).some((s) => s.inputsScanWork > 0)).toBe(true);
		await agent.expectNoAssign();
	}, 120_000);

	it("以配置错误失败 2", async () => {
		const { runId, resolvedBefore, roundsBefore } = await run(
			fillFor(MAX_SERVER_MESSAGE_BYTES) + 1,
		);
		await eventually(async () => {
			expect((await rig.api.node(runId, "sink")).status).toBe("failed");
		}, 60_000);
		expect((await rig.api.node(runId, "sink")).error?.kind).toBe("config_error");
		const budget = rig.resolved.slice(resolvedBefore).at(-1);
		expect(budget?.exhausted).toBe(true);
		expect(budget?.used).toBe(MAX_SERVER_MESSAGE_BYTES);
		for (const round of rig.rounds.slice(roundsBefore)) expect(round.inputsScanWork).toBe(0);
		await agent.expectNoAssign();
	}, 120_000);
});
