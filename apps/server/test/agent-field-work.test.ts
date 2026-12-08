// Agent 发来的安装状态的处理。
import { create } from "@bufbuild/protobuf";
import { type AgentMessage, AgentMessageSchema, InstallState } from "@sfly/proto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PACKAGE_PARSE_BUDGET, quotaOf } from "../src/gateway/field-quota.js";
import { storable } from "../src/gateway/storable.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";
import { countParses } from "./support/work-counters.js";

const MARKER = "work-counter-marker";

const metadata = (extra = "") => JSON.stringify({ note: MARKER, extra });

const MIB = 1024 * 1024;

type Body = NonNullable<AgentMessage["body"]["case"]>;
type ValueOf<C extends Body> = Extract<AgentMessage["body"], { case: C }>["value"];

/** 把一条消息交给整形入口。 */
function through<C extends "hello" | "install">(kind: C, value: object): { out: ValueOf<C> } {
	const message = create(AgentMessageSchema, { body: { case: kind, value } } as never);
	const stored = storable(message);
	if (stored.body.case !== kind) throw new Error(`不是 ${kind}`);
	return { out: stored.body.value as ValueOf<C> };
}

/**
 * 带记号的元信息文本，按 UTF-8 算约 `target` 字节。`item` 是数组里重复的一项（JSON 文本）：
 * `"\\u0001"` 经过处理会变长，`"\\u0000"` 经过处理会变短，`"x"` 处理前后不变。
 */
function sizedMetadata(target: number, item: string): string {
	const head = `{"note":"${MARKER}","v":[`;
	const tail = '"x"]}';
	const text = `${head}${`${item},`.repeat(Math.floor((target - head.length - tail.length) / (item.length + 1)))}${tail}`;
	if (Buffer.byteLength(text) > target) throw new Error("构造的元信息超过了目标大小");
	return text;
}
const GROWS = '"\\u0001"';
const SHRINKS = '"\\u0000"';
const STAYS = '"x"';

describe("Agent 的安装状态的处理", () => {
	let cp: TestControlPlane;
	const agents: FakeAgent[] = [];
	let counter: ReturnType<typeof countParses>;
	const timers = {
		pending: [] as Array<() => void>,
		set(callback: () => void) {
			timers.pending.push(callback);
			return timers.pending.length - 1;
		},
		clear() {},
	};

	beforeEach(async () => {
		timers.pending = [];
		cp = await startTestControlPlane({ installStatusTimers: timers });
		counter = countParses(MARKER);
	});
	afterEach(async () => {
		counter.stop();
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
	});

	const connect = async () => {
		const agent = await FakeAgent.connect(
			cp.grpcUrl,
			{ name: "agent-a", slots: 4 },
			{ clock: cp.clock },
		);
		agents.push(agent);
		return agent;
	};
	const install = (agent: FakeAgent, metadataJson: string, state = InstallState.INSTALLED) =>
		agent.send({
			case: "install",
			value: {
				package: "stub",
				version: "1.0.0",
				state,
				devPackages: [{ name: "dev-a", source: "/src/a", metadataJson }],
			},
		});

	it("开发版节点包的元信息照常处理", async () => {
		const agent = await connect();
		counter.count.inLock = 0;
		counter.count.outside = 0;
		install(agent, metadata());
		await agent.sync();
		expect(counter.count.outside).toBeGreaterThan(0);
		expect(counter.count.inLock).toBe(0);
	});

	it("太大的元信息被记成空，不做解析", async () => {
		const agent = await connect();
		counter.count.inLock = 0;
		counter.count.outside = 0;
		install(agent, metadata("x".repeat(quotaOf("DevPackage.metadata_json"))));
		await agent.sync();
		expect(counter.count.outside + counter.count.inLock).toBe(0);
	});

	it("连续上报的安装状态合并写入时，只多处理最后一条", async () => {
		const agent = await connect();
		install(agent, metadata("0"), InstallState.INSTALLING);
		await agent.sync();
		counter.count.inLock = 0;
		counter.count.outside = 0;
		for (let i = 1; i <= 5; i++) install(agent, metadata(String(i)), InstallState.INSTALLING);
		await agent.sync();
		expect(counter.count.outside).toBe(5);

		timers.pending[0]?.();
		await eventually(() => expect(counter.count.outside).toBe(6));
		expect(counter.count.inLock).toBe(0);
	});

	it("内容相同的上报不重复处理", async () => {
		const agent = await connect();
		install(agent, metadata());
		await agent.sync();
		timers.pending[0]?.();
		counter.count.inLock = 0;
		counter.count.outside = 0;
		install(agent, metadata());
		await agent.sync();
		expect(counter.count.outside).toBe(1);
		expect(counter.count.inLock).toBe(0);
	});

	const installMany = (agent: FakeAgent, items: Array<{ name: string; metadataJson: string }>) =>
		agent.send({
			case: "install",
			value: {
				package: "stub",
				version: "1.0.0",
				state: InstallState.INSTALLED,
				devPackages: items.map((item) => ({ ...item, source: "/src" })),
			},
		});

	it("一条消息里元信息的送去解析的总量用完后，后面的项经过控制面也不再解析", async () => {
		const agent = await connect();
		counter.count.sizes = [];
		const first = sizedMetadata(4 * MIB, GROWS);
		const second = sizedMetadata(3.5 * MIB, GROWS);
		const last = sizedMetadata(3 * MIB, STAYS);
		installMany(agent, [
			{ name: "first", metadataJson: first },
			{ name: "second", metadataJson: second },
			{ name: "last", metadataJson: last },
		]);
		await agent.sync();
		expect(counter.count.sizes).toContain(Buffer.byteLength(first));
		expect(counter.count.sizes).toContain(Buffer.byteLength(second));
		expect(counter.count.sizes).not.toContain(Buffer.byteLength(last));
	});
});

describe("一条消息里有多项开发版节点包的元信息时", () => {
	let counter: ReturnType<typeof countParses>;
	beforeEach(() => {
		counter = countParses(MARKER);
	});
	afterEach(() => counter.stop());

	const parsed = () => counter.count.outside + counter.count.inLock;
	const dev = (items: Array<[string, string]>) =>
		items.map(([name, metadataJson]) => ({ name, source: "/src", metadataJson }));
	const names = (out: { devPackages: Array<{ name: string }> }) =>
		out.devPackages.map((p) => p.name);

	it.each([
		["握手", "hello"],
		["安装状态", "install"],
	] as const)("%s里处理后变长而没有留下的项也算进送去解析的总量，总量用完后的项不再解析", (_, kind) => {
		const grows = sizedMetadata(4 * MIB, GROWS);
		const dropped = sizedMetadata(3.5 * MIB, GROWS);
		const refused = sizedMetadata(3 * MIB, STAYS);
		const { out } = through(kind, {
			devPackages: dev([
				["kept", grows],
				["dropped", dropped],
				["refused", refused],
			]),
		});
		expect(parsed()).toBe(2);
		expect(counter.count.bytes).toBe(Buffer.byteLength(grows) + Buffer.byteLength(dropped));
		expect(counter.count.bytes).toBeLessThanOrEqual(PACKAGE_PARSE_BUDGET);
		expect(names(out)).toEqual(["kept"]);
	});

	it("处理后变短的项按处理前的大小计入送去解析的总量", () => {
		const first = sizedMetadata(4 * MIB, SHRINKS);
		const second = sizedMetadata(4 * MIB, SHRINKS);
		const refused = sizedMetadata(2.5 * MIB, STAYS);
		const { out } = through("hello", {
			devPackages: dev([
				["first", first],
				["second", second],
				["refused", refused],
			]),
		});
		expect(parsed()).toBe(2);
		expect(counter.count.bytes).toBe(Buffer.byteLength(first) + Buffer.byteLength(second));
		expect(counter.count.bytes).toBeLessThanOrEqual(PACKAGE_PARSE_BUDGET);
		expect(names(out)).toEqual(["first", "second"]);
	});

	it("每条消息各有自己的总量", () => {
		const item = sizedMetadata(5 * MIB, STAYS);
		for (let i = 0; i < 3; i++) {
			const { out } = through("hello", { devPackages: dev([["a", item]]) });
			expect(names(out)).toEqual(["a"]);
		}
		expect(parsed()).toBe(3);
	});
});
