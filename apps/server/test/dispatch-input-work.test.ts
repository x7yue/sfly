import { afterEach, describe, expect, it } from "vitest";
import { queryRows, REF_P, sinkDocument, taskRows } from "./support/assign-size-fixture.js";
import { connectPreparing, type Rig, startRig } from "./support/dispatch-fixture.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { packageMetadata, publishPackage } from "./support/package-archive.js";

const ITEM_LIMIT = 10_000;
const MESSAGE_BYTES = 200_000;

describe("任务输入的处理：处理不了的任务以 config_error 失败，排队很多时分几轮处理", () => {
	let rig: Rig;
	let agent: FakeAgent;
	let other: FakeAgent | undefined;

	afterEach(async () => {
		await agent?.disconnect();
		await other?.disconnect();
		other = undefined;
		await rig?.close();
	});

	const start = async (limits: Record<string, number>, slots = 4) => {
		rig = await startRig({ limits: { messageBytes: MESSAGE_BYTES, ...limits } });
		agent = await connectPreparing(rig, "worker", slots);
		const id = await rig.api.orchestrationWith(
			{ ...sinkDocument([REF_P]), default_agent: "worker" },
			"sink",
		);
		return id;
	};

	it("输入处理不了的任务：不派发、不记录输入、不发令牌，失败说明不含输入内容", async () => {
		const id = await start({ maskUnits: ITEM_LIMIT });
		const small = await rig.api.triggerOk(id, { p: "x".repeat(50), q: "q" });
		const large = await rig.api.triggerOk(id, { p: "y".repeat(2 * ITEM_LIMIT), q: "q" });
		await agent.ready();
		await eventually(async () => {
			expect((await rig.api.node(large, "sink")).status).toBe("failed");
			expect((await rig.api.node(small, "sink")).status).not.toBe("failed");
		});
		const task = await agent.nextAssign({ timeoutMs: 10_000 });
		expect(task.runId).toBe(small);
		await agent.expectNoAssign();

		const node = await rig.api.node(large, "sink");
		expect(node.error?.kind).toBe("config_error");
		expect(node.error?.message).not.toContain("yyyy");
		const [row] = await taskRows(rig.cp.database.url, large, "sink");
		expect(row?.inputs).toBeNull();
		expect(
			await queryRows(rig.cp.database.url, "select 1 from api_tokens where task_id = $1", [
				row?.id,
			]),
		).toHaveLength(0);

		const stats = rig.rounds.find((s) => s.items > 0);
		expect(stats?.maskUnits).toBeGreaterThan(0);
		// 处理量没有随输入长度一直增长。
		expect(stats?.maskUnits ?? 0).toBeLessThan(ITEM_LIMIT + 2 * ITEM_LIMIT + 100);
	}, 60_000);

	it("处理量随输入增长的任务同样失败，别的任务照常派发", async () => {
		const id = await start({ maskUnits: ITEM_LIMIT });
		rig.onMask.current = (tally, inputs) => {
			const size = JSON.stringify(inputs).length;
			tally.units += size > 1_000 ? 10 * ITEM_LIMIT : 5;
		};
		const small = await rig.api.triggerOk(id, { p: "x".repeat(50), q: "q" });
		const large = await rig.api.triggerOk(id, { p: "y".repeat(2_000), q: "q" });
		await agent.ready();
		await eventually(async () => {
			expect((await rig.api.node(large, "sink")).status).toBe("failed");
		});
		expect((await rig.api.node(large, "sink")).error?.kind).toBe("config_error");
		const task = await agent.nextAssign({ timeoutMs: 10_000 });
		expect(task.runId).toBe(small);
		await agent.expectNoAssign();
		const total = rig.rounds.reduce((n, s) => n + s.maskUnits, 0);
		expect(total).toBeGreaterThan(10 * ITEM_LIMIT);
	}, 60_000);

	it("排队的任务很多时分几轮处理：每轮处理一部分，全部照常派发", async () => {
		const TASKS = 12;
		const EXTRA = 50_000;
		const id = await start({ postUnits: 8 * 4 * EXTRA, maskUnits: 10 * EXTRA }, TASKS + 4);
		rig.onMask.current = (tally) => {
			tally.units += EXTRA;
		};
		const runs: string[] = [];
		for (let i = 0; i < TASKS; i++) runs.push(await rig.api.triggerOk(id, { p: `v${i}`, q: "q" }));
		await agent.ready();
		const seen = new Set<string>();
		for (let i = 0; i < TASKS; i++) seen.add((await agent.nextAssign({ timeoutMs: 20_000 })).runId);
		expect(seen.size).toBe(TASKS);

		const rounds = rig.rounds.filter((s) => s.items > 0);
		expect(rounds.length).toBeGreaterThan(1);
		for (const round of rounds) {
			// 每轮只处理一部分，不会一口气处理完所有排队的任务。
			expect(round.items).toBeLessThanOrEqual(4);
			expect(round.maskUnits).toBeGreaterThanOrEqual(round.items * EXTRA);
		}
		expect(rounds[0]?.items).toBe(4);
		expect(rounds[0]?.continuation).toBe("scheduled");
		expect(rounds.reduce((n, s) => n + s.items, 0)).toBe(TASKS);
	}, 60_000);

	/** 带着输入失败的场景：节点 sink 的输入 `must` 接节点 a 的输出，类型不符。 */
	const startFailing = async (size: number, limits: Record<string, number> = {}, slots = 10) => {
		rig = await startRig({ limits: { messageBytes: MESSAGE_BYTES, ...limits } });
		await publishPackage(rig.cp, "typed", "1.0.0", {
			echo: {
				outputs: ["v"],
				inputs: { properties: { must: { type: "string" } }, additionalProperties: true },
			},
		});
		agent = await connectPreparing(rig, "worker", slots);
		other = await connectPreparing(rig, "worker-b", slots);
		const inputs = Object.fromEntries(Array.from({ length: size }, (_, i) => [`v${i}`, "x"]));
		return rig.api.orchestrationWith(
			{
				default_agent: "worker",
				nodes: [
					{ id: "entry", kind: "entry", params: [] },
					{ id: "a", kind: "package", package: "stub", node: "echo", inputs: {} },
					{
						id: "sink",
						kind: "package",
						package: "typed",
						node: "echo",
						agent: "worker-b",
						inputs: { ...inputs, must: "${{ nodes.a.outputs.v }}" },
					},
				],
				edges: [
					{ from: "entry", to: "a", kind: "chain" },
					{ from: "a", to: "sink", kind: "chain" },
				],
				packages: { stub: "1.0.0", typed: "1.0.0" },
			},
			"many",
		);
	};

	/** 触发 `count` 次，等前面的节点都完成；返回运行的 ID。 */
	const runThrough = async (id: string, count: number) => {
		const runs: string[] = [];
		for (let i = 0; i < count; i++) runs.push(await rig.api.triggerOk(id, {}));
		await agent.ready();
		for (let i = 0; i < count; i++)
			await agent.succeed(await agent.nextAssign({ timeoutMs: 20_000 }), { v: 5 });
		await other?.ready();
		return runs;
	};

	it("带着输入失败的任务，输入比一条消息能放的大：不记录输入、不处理它", async () => {
		const id = await startFailing(20_000);
		let masked = 0;
		rig.onMask.current = () => {
			masked++;
		};
		const run = (await runThrough(id, 1))[0] as string;
		await eventually(async () => expect((await rig.api.node(run, "sink")).status).toBe("failed"));
		await agent.expectNoAssign();
		const node = await rig.api.node(run, "sink");
		expect(node.error?.kind).toBe("config_error");
		const [row] = await taskRows(rig.cp.database.url, run, "sink");
		expect(row?.inputs).toBeNull();
		const stats = rig.rounds.find((s) => s.inputsScanWork > 1_000);
		expect(stats?.maskUnits).toBe(0);
		expect(stats?.accountedBytes).toBeGreaterThanOrEqual(MESSAGE_BYTES);
		expect(stats?.inputsScanWork).toBeLessThanOrEqual(MESSAGE_BYTES);
		expect(stats?.stringifyChars).toBe(0);
		// 只有 a 派发过：没有为 sink 生成令牌，也没有处理它的输入。
		expect(rig.work.tokens).toBe(1);
		expect(masked).toBe(1);
	}, 60_000);

	it("带着输入失败的任务：记录输入，计入这一轮的处理量，分几轮处理", async () => {
		const KEYS = 4_000;
		const TASKS = 6;
		const id = await startFailing(KEYS, { contentBytes: 90_000 });
		const runs = await runThrough(id, TASKS);
		await eventually(async () => {
			for (const run of runs) expect((await rig.api.node(run, "sink")).status).toBe("failed");
		}, 30_000);
		for (const run of runs) {
			const [row] = await taskRows(rig.cp.database.url, run, "sink");
			expect(Object.keys(row?.inputs ?? {})).toHaveLength(KEYS + 1);
		}
		const rounds = rig.rounds.filter((s) => s.agent.name === "worker-b" && s.items > 0);
		expect(rounds.length).toBeGreaterThan(1);
		for (const round of rounds) {
			expect(round.items).toBeLessThanOrEqual(2);
			// 都计入了。
			expect(round.maskUnits).toBeGreaterThanOrEqual(round.items * KEYS * 7);
			expect(round.accountedBytes).toBeGreaterThanOrEqual(round.items * KEYS * 10);
		}
		expect(rounds.reduce((n, s) => n + s.items, 0)).toBe(TASKS);
	}, 60_000);

	it("节点包的版本要求不满足而失败的任务：输入量也计入这一轮的累计，分几轮处理", async () => {
		const TASKS = 6;
		const SIZE = 30_000;
		rig = await startRig({ limits: { messageBytes: MESSAGE_BYTES, contentBytes: 90_000 } });
		const metadata = packageMetadata({ name: "demo-dev", version: "dev", requires_sdk: ">=99" });
		agent = await FakeAgent.connect(
			rig.cp.grpcUrl,
			{ name: "worker", slots: 10 },
			{ preparing: true },
		);
		// 新方案（#1215）：清单在 Welcome 之后单独上报，派发前等到控制面处理完。
		agent.send({
			case: "devPackages",
			value: {
				packages: [
					{ name: "demo-dev", source: "/src/demo-dev", metadataJson: JSON.stringify(metadata) },
				],
			},
		});
		await agent.sync();
		const id = await rig.api.orchestrationWith(
			{
				default_agent: "worker",
				nodes: [
					{ id: "entry", kind: "entry", params: [{ name: "p", type: "string" }] },
					{
						id: "p",
						kind: "package",
						package: "demo-dev",
						node: "ping",
						inputs: { host: "${{ params.p }}" },
					},
				],
				edges: [{ from: "entry", to: "p", kind: "chain" }],
				packages: { "demo-dev": "dev" },
			},
			"versions",
		);
		const runs: string[] = [];
		for (let i = 0; i < TASKS; i++) runs.push(await rig.api.triggerOk(id, { p: "a".repeat(SIZE) }));
		await agent.ready();
		await eventually(async () => {
			for (const run of runs) expect((await rig.api.node(run, "p")).status).toBe("failed");
		}, 30_000);
		const first = await rig.api.node(runs[0] as string, "p");
		expect(first.error?.kind).toBe("env_error");
		const rounds = rig.rounds.filter((s) => s.items > 0);
		expect(rounds.length).toBeGreaterThan(1);
		for (const round of rounds) {
			expect(round.items).toBeLessThanOrEqual(4);
			expect(round.accountedBytes).toBeGreaterThanOrEqual(round.items * SIZE);
		}
		expect(rounds.reduce((n, s) => n + s.items, 0)).toBe(TASKS);
	}, 60_000);
});
