// 最低支持的 Agent 版本（#436，docs/ARCHITECTURE.md §5.5「最低支持的 Agent 版本」）：低于它的 Agent 握手时被拒绝，
// 报错（Agent 打在自己的标准错误上）、控制面的日志和 Agent 页（列表响应的 rejected_agents）都写明原因和手动升级的下一步；
// 升级之后连上来就不再列出。Hello 不带时钟读数的连接也被拒绝。真实控制面和数据库，假 Agent 走真实的 gRPC。
import { agentsApi } from "@sfly/schema";
import pg from "pg";
import { afterEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { MIN_AGENT_VERSION } from "../src/agents/min-agent-version.js";
import { FakeAgent } from "./support/fake-agent.js";
import type { ManualClock } from "./support/manual-clock.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const PUBLIC_URL = "http://sfly.example.com:8080";
const BELOW = "0.3.9";

describe("最低支持的 Agent 版本", () => {
	let cp: TestControlPlane | undefined;
	let warnings: MockInstance<typeof console.warn> | undefined;
	const agents: FakeAgent[] = [];
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp?.close();
		cp = undefined;
		warnings?.mockRestore();
	});

	const list = async () => {
		const res = await (cp as TestControlPlane).fetch("/projects/default/agents");
		expect(res.status).toBe(200);
		return agentsApi.list.response.parse(await res.json());
	};
	const registered = async () => {
		const db = new pg.Client({ connectionString: (cp as TestControlPlane).database.url });
		await db.connect();
		try {
			return (await db.query("select name from agents order by name")).rows.map((r) => r.name);
		} finally {
			await db.end();
		}
	};

	it("低于最低版本：握手被拒绝，报错和日志写明原因和怎么手动升级；Agent 页列出它；升级之后连上就不再列出", async () => {
		warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
		cp = await startTestControlPlane({ publicHttpUrl: PUBLIC_URL, logger: true });
		const old = FakeAgent.connect(cp.grpcUrl, { name: "old-box", agentVersion: BELOW });

		await expect(old).rejects.toThrow(
			`Agent「old-box」的版本 ${BELOW} 低于控制面支持的最低版本 ${MIN_AGENT_VERSION}`,
		);
		await expect(old).rejects.toThrow(`curl -fsSL ${PUBLIC_URL}/install.sh | sh -s --`);
		await expect(old).rejects.toMatchObject({ code: 9 }); // failed_precondition
		// 没有登记：它连不上，也不会拿到 Welcome、更新到控制面的版本。
		expect(await registered()).toEqual([]);

		const listed = await list();
		expect(listed.min_agent_version).toBe(MIN_AGENT_VERSION);
		expect(listed.rejected_agents).toEqual([
			{
				name: "old-box",
				agent_version: BELOW,
				min_version: MIN_AGENT_VERSION,
				rejected_at: cp.clock.now().toISOString(),
				message: expect.stringContaining("手动升级：重新运行安装命令"),
			},
		]);
		const logged = warnings.mock.calls.map((c) => String(c[0]));
		expect(logged.filter((line) => line.includes("old-box"))).toEqual([
			expect.stringContaining(`项目 default 的Agent「old-box」的版本 ${BELOW} 低于`),
		]);

		// 退避重连又被拒：日志同一台 10 分钟只写一行，页面上是最近一次。
		(cp.clock as ManualClock).advance(60_000);
		await expect(
			FakeAgent.connect(cp.grpcUrl, { name: "old-box", agentVersion: BELOW }),
		).rejects.toThrow(/低于控制面支持的最低版本/);
		expect(warnings.mock.calls.filter((c) => String(c[0]).includes("old-box"))).toHaveLength(1);
		expect((await list()).rejected_agents[0]?.rejected_at).toBe(cp.clock.now().toISOString());

		// 升级到最低版本之后照常连上，不再列出。
		agents.push(
			await FakeAgent.connect(cp.grpcUrl, { name: "old-box", agentVersion: MIN_AGENT_VERSION }),
		);
		expect((await list()).rejected_agents).toEqual([]);
		expect(await registered()).toEqual(["old-box"]);
	});

	it("最低版本本身、更新的版本照常连上", async () => {
		cp = await startTestControlPlane();
		for (const version of [MIN_AGENT_VERSION, "99.0.0"]) {
			const agent = await FakeAgent.connect(cp.grpcUrl, {
				name: `v-${version}`,
				agentVersion: version,
			});
			agents.push(agent);
		}
		expect((await list()).rejected_agents).toEqual([]);
	});

	it("认证不过的旧版本 Agent：照旧按凭据拒绝，不记到 Agent 页上（没有凭据的连接不能往页面上写）", async () => {
		cp = await startTestControlPlane();
		await expect(
			FakeAgent.connect(cp.grpcUrl, { name: "intruder", agentVersion: BELOW, token: "wrong" }),
		).rejects.toMatchObject({ code: 16 }); // unauthenticated，不是版本太旧
		expect((await list()).rejected_agents).toEqual([]);
	});

	it("别的项目里被拒的 Agent 不出现在这个项目的列表里", async () => {
		cp = await startTestControlPlane();
		const db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
		await db.query(
			"insert into projects (id, display_name, created_at) values ('alpha', 'alpha', now()) on conflict do nothing",
		);
		await db.end();
		const issued = await cp.current.agentCredentials.issue("alpha" as never, "old-alpha");
		await expect(
			FakeAgent.connect(cp.grpcUrl, {
				name: "old-alpha",
				agentVersion: BELOW,
				token: issued.token,
			}),
		).rejects.toThrow(/低于控制面支持的最低版本/);
		expect((await list()).rejected_agents).toEqual([]);
	});

	it("Hello 不带时钟读数（monotonic_ms 为 0）：拒绝，不登记", async () => {
		cp = await startTestControlPlane();
		await expect(
			FakeAgent.connect(cp.grpcUrl, { name: "no-clock", monotonicMs: 0n, agentTimeUnixMs: 0n }),
		).rejects.toThrow(/Hello 没有带时钟读数/);
		expect(await registered()).toEqual([]);
	});
});
