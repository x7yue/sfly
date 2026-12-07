// Agent 发来的安装状态的处理。
import { InstallState } from "@sfly/proto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { quotaOf } from "../src/gateway/field-quota.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";
import { countParses } from "./support/work-counters.js";

const MARKER = "work-counter-marker";

const metadata = (extra = "") => JSON.stringify({ note: MARKER, extra });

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
});
