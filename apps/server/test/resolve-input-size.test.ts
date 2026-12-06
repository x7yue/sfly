// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { MAX_SERVER_MESSAGE_BYTES } from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { orchestration } from "./support/chains.js";
import { connectPreparing, type Rig, startRig } from "./support/dispatch-fixture.js";
import { eventually } from "./support/eventually.js";
import type { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";

// 解析后的输入大小在上限边上：上限以内的交给后面的派发步骤，超过的在解析这一步就停。

/** 参数值的长度（同一个值被引用多次）。 */
const PAD = 1_000_000;
/** 引用的个数。 */
const COPIES = 4;
/** 离开上限一点点，后面的步骤也放得下。 */
const MARGIN = 64 * 1024;

const FIELDS = Array.from({ length: COPIES }, (_, i) => `f${i}`);
const pad = "p".repeat(PAD);

/** 解析之后的输入写成 JSON 的字节数，按填充文字的长度。 */
const sizeWith = (fill: number): number =>
	Buffer.byteLength(
		JSON.stringify({ ...Object.fromEntries(FIELDS.map((f) => [f, pad])), fill: "x".repeat(fill) }),
	);
/** 让解析后的输入恰为 `target` 字节的填充文字长度。 */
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

describe("解析后的输入大小在上限边上", () => {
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

	it("输入大小比上限小一点：整条消息也放得下，照常派发", async () => {
		const { runId, resolvedBefore } = await run(fillFor(MAX_SERVER_MESSAGE_BYTES - MARGIN));
		const task = await agent.nextAssign({ timeoutMs: 60_000 });
		expect(task.runId).toBe(runId);
		const budget = rig.resolved.slice(resolvedBefore).at(-1);
		expect(budget?.used).toBe(MAX_SERVER_MESSAGE_BYTES - MARGIN);
		expect(budget?.exhausted).toBe(false);
	}, 120_000);

	it("输入大小恰好在上限：这一步通过，整条消息放不下，由后面的步骤拒绝", async () => {
		const { runId, resolvedBefore, roundsBefore } = await run(fillFor(MAX_SERVER_MESSAGE_BYTES));
		await eventually(async () => {
			expect((await rig.api.node(runId, "sink")).status).toBe("failed");
		}, 60_000);
		expect((await rig.api.node(runId, "sink")).error?.kind).toBe("config_error");
		const budget = rig.resolved.slice(resolvedBefore).at(-1);
		expect(budget?.used).toBe(MAX_SERVER_MESSAGE_BYTES);
		expect(budget?.exhausted).toBe(false);
		// 走到了派发的后续步骤：数过输入。
		expect(rig.rounds.slice(roundsBefore).some((s) => s.inputsScanWork > 0)).toBe(true);
		await agent.expectNoAssign();
	}, 120_000);

	it("超过上限一个字节：在解析这一步就停，没有进入后面的步骤", async () => {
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
