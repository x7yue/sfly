// 每个会话一个工作区（#1134，ADR 0035）：控制面每一轮交给助手服务的 `workbench.workdir`。新建的会话是 `/work/sessions/<会话 ID>`，
// 同一个项目的两个会话互不相同；升级前建的会话（`sessions.workdir` 为空）继续用共用的 `/work`。真实控制面 + 数据库 + 假助手服务。
import type { SessionView } from "@sfly/schema";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { FakeAssistant } from "./support/fake-assistant.js";
import { seedSession } from "./support/sessions.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";
import { asUsers, type UserFetch } from "./support/user-api.js";

const WORKBENCH = "workbench-a";

describe("每个会话一个工作区", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let assistant: FakeAssistant;
	let workbench: FakeAgent;
	let users: UserFetch;

	beforeAll(async () => {
		assistant = await FakeAssistant.start();
		cp = await startTestControlPlane({
			assistantUrl: assistant.url,
			assistantSecret: assistant.secret,
			workbenchAgent: WORKBENCH,
			assistantReconnectMs: { min: 20, max: 100 },
		});
		users = asUsers(cp);
		api = new ApiClient(users);
		workbench = await FakeAgent.connect(
			cp.grpcUrl,
			{ name: WORKBENCH, peer: { port: 7001, publicAddress: "10.0.0.5" } },
			{ clock: cp.clock },
		);
		await assistant.connected();
	}, 60_000);
	afterAll(async () => {
		await workbench?.disconnect();
		await cp?.close();
		await assistant?.close();
	});
	beforeEach(async () => {
		await cp.current.sessionService.idle();
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			await client.query("delete from sessions");
		} finally {
			await client.end();
		}
		assistant.prompts.length = 0;
	});

	const workdirOf = (promptIndex: number) => assistant.prompts[promptIndex]?.body.workbench.workdir;

	it("同一个项目的两个新会话：各自是 /work/sessions/<自己的 ID>，互不相同，每一轮都一样（接着说也是）", async () => {
		const first = (await (
			await api.post("/projects/default/sessions", { text: "甲的事" }, "alice")
		).json()) as SessionView;
		await eventually(() => expect(assistant.prompts).toHaveLength(1));
		expect(workdirOf(0)).toBe(`/work/sessions/${first.id}`);
		// 甲这一轮做完，乙再开始；乙的目录不是甲的。
		assistant.emit(first.id, 1, {
			type: "turn_end",
			turn: 1,
			outcome: "completed",
			reason: "助手已完成",
			steps: 1,
			model_calls: 1,
			duration_ms: 1,
			usage: { input: 1, output: 1, cache_read: 0, cache_write: 0 },
		});
		await eventually(async () => {
			const view = await api.getJson<{ status: string }>(`/sessions/${first.id}`);
			expect(view).toBeDefined();
		});
		await eventually(() => expect(assistant.prompts).toHaveLength(1));
		const second = (await (
			await api.post("/projects/default/sessions", { text: "乙的事" }, "bob")
		).json()) as SessionView;
		await eventually(() => expect(assistant.prompts.length).toBeGreaterThanOrEqual(2));
		expect(workdirOf(1)).toBe(`/work/sessions/${second.id}`);
		expect(workdirOf(1)).not.toBe(workdirOf(0));
		// 库里记着，之后每一轮都按它。
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			const { rows } = await client.query<{ id: string; workdir: string | null }>(
				"select id, workdir from sessions order by created_at",
			);
			expect(rows.map((r) => r.workdir)).toEqual([
				`/work/sessions/${first.id}`,
				`/work/sessions/${second.id}`,
			]);
		} finally {
			await client.end();
		}
	});

	it("不带第一句话建会话（#1134）：201、空闲、没有事件、不碰助手服务、不占项目的位置；workdir 已定好并在读取里返回；第一次说话才开始第一轮，用的就是这个目录，标题换成这句话", async () => {
		const created = await api.post("/projects/default/sessions", {}, "alice");
		expect(created.status).toBe(201);
		const view = (await created.json()) as SessionView;
		expect(view).toMatchObject({
			status: "idle",
			title: "新会话",
			workdir: `/work/sessions/${view.id}`,
			queue_position: null,
		});
		expect(assistant.prompts).toHaveLength(0);
		const detail = await api.getJson<{ events: unknown[]; workdir: string }>(
			`/sessions/${view.id}`,
		);
		expect(detail.events).toEqual([]);
		expect(detail.workdir).toBe(view.workdir);
		// 不占项目的位置：另一个会话马上能开始第一轮。
		const other = await api.post("/projects/default/sessions", { text: "别的会话的事" }, "bob");
		expect(((await other.json()) as SessionView).status).toBe("running");
		await eventually(() => expect(assistant.prompts).toHaveLength(1));
	});

	it("空会话第一次说话：开始第一轮，prompt 里的 workdir 就是读取里返回的那个，标题是这句话", async () => {
		const created = await api.post("/projects/default/sessions", {}, "alice");
		const view = (await created.json()) as SessionView;
		const said = await api.post(`/sessions/${view.id}/messages`, { text: "修到通过" }, "alice");
		expect(said.status).toBe(200);
		await eventually(() => expect(assistant.prompts).toHaveLength(1));
		expect(assistant.prompts[0]?.body).toMatchObject({
			turn: 1,
			text: "修到通过",
			workbench: { workdir: view.workdir },
		});
		const after = await api.getJson<{ title: string; workdir: string }>(`/sessions/${view.id}`);
		expect(after).toMatchObject({ title: "修到通过", workdir: view.workdir });
	});

	it("升级前建的会话（workdir 为空）：继续用共用的 /work", async () => {
		const creator = await users.userId("tester");
		const id = await seedSession(cp.database.url, {
			status: "idle",
			title: "升级前的会话",
			createdByUserId: creator,
		});
		const said = await api.post(`/sessions/${id}/messages`, { text: "接着做" });
		expect(said.status).toBe(200);
		await eventually(() => expect(assistant.prompts).toHaveLength(1));
		expect(workdirOf(0)).toBe("/work");
	});
});
