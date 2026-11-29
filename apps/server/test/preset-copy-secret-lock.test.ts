// 复制预设、复制场景和删除密钥同时进行（#910）：复制在自己的事务里给引用的密钥行加共享锁，删除先给这一行加排他锁、再数引用，
// 所以两边总有一个等另一个提交，库里不会留下引用没有的密钥的预设。两个方向各一条，等待只用来把先后定住（只看被测试自己的持锁
// 连接挡住的会话，`support/lock-waits.ts`），断言的是结果：状态码、错误码和库里最后的样子。产品代码里没有暂停点。
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent } from "./support/fake-agent.js";
import { backendPid, blockedBy } from "./support/lock-waits.js";
import { publishPackage } from "./support/package-archive.js";
import { createPresetOk, presetScenario } from "./support/presets.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

describe("复制预设、复制场景和删除密钥同时进行", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let observer: pg.Client;
	const query = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) =>
		(await observer.query(sql, args)).rows as T[];
	/** 引用了项目里没有的密钥的预设（名字）。 */
	const dangling = async () =>
		(
			await query<{ name: string }>(
				`select p.name from run_presets p, jsonb_each_text(p.secret_refs) ref
				where not exists (select 1 from project_secrets s where s.name = ref.value)`,
			)
		).map((r) => r.name);

	/**
	 * 开一个持锁的连接：`lock` 给密钥 cluster-token 加锁，发出 `request`，等它被这个连接挡住，再在持锁的事务里做 `then`、提交，
	 * 返回请求的响应。
	 */
	const whileHolding = async (
		lock: string,
		request: () => Promise<Response>,
		then: (holder: pg.Client) => Promise<unknown>,
	) => {
		const holder = new pg.Client({ connectionString: cp.database.url });
		await holder.connect();
		try {
			const pid = await backendPid(holder);
			await holder.query("begin");
			await holder.query(lock);
			const pending = request();
			await expect.poll(() => blockedBy(observer, pid)).toBe(1);
			await then(holder);
			await holder.query("commit");
			return await pending;
		} finally {
			await holder.end();
		}
	};
	const EXCLUSIVE = "select 1 from project_secrets where name = 'cluster-token' for update";
	const SHARED = "select 1 from project_secrets where name = 'cluster-token' for share";

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		observer = new pg.Client({ connectionString: cp.database.url });
		await observer.connect();
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		await (await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" })).disconnect();
		await api.setSecret("cluster-token", "fake-lock-token-2b8e");
	});
	afterEach(async () => {
		await observer.end();
		await cp.close();
	});

	it("删除先拿到锁、复制预设等着：删除提交后复制不做，400 invalid_preset 写明是哪个密钥，没有新的悬空引用", async () => {
		const id = await api.orchestrationWith(presetScenario());
		const preset = await createPresetOk(api, id, {
			name: "源",
			params: [{ name: "token", secret_ref: "cluster-token" }],
		});
		// 持锁的连接直接删掉这一行，绕过了删除时数引用的检查：相当于删除数引用时，源预设的引用已经被别人去掉、提交了。
		const res = await whileHolding(
			EXCLUSIVE,
			() => api.post(`/orchestrations/${id}/presets/${preset.id}/copy`, { name: "副本" }),
			(holder) => holder.query("delete from project_secrets where name = 'cluster-token'"),
		);
		expect(res.status, await res.clone().text()).toBe(400);
		expect(await res.text()).toContain("cluster-token");
		// 只有测试自己弄坏的源预设，没有副本。
		expect(await dangling()).toEqual(["源"]);
	});

	it("删除先拿到锁、复制场景等着：删除提交后整个复制不做，409 secret_not_found，没有副本也没有新的悬空引用", async () => {
		const id = await api.orchestrationWith(presetScenario(), "源场景");
		await createPresetOk(api, id, {
			name: "源",
			params: [{ name: "token", secret_ref: "cluster-token" }],
		});
		const res = await whileHolding(
			EXCLUSIVE,
			() => api.post(`/orchestrations/${id}/copy`, { name: "副本" }),
			(holder) => holder.query("delete from project_secrets where name = 'cluster-token'"),
		);
		expect(res.status, await res.clone().text()).toBe(409);
		expect(((await res.json()) as { error: { code: string } }).error.code).toBe("secret_not_found");
		expect(await query("select id from orchestrations where name = '副本'")).toEqual([]);
		expect(await dangling()).toEqual(["源"]);
	});

	it("复制先拿到锁、删除等着：副本写下、提交之后，删除看得到副本的引用，409 secret_in_use，引用处是副本，密钥还在", async () => {
		const id = await api.orchestrationWith(presetScenario(), "源场景");
		const preset = await createPresetOk(api, id, {
			name: "源",
			params: [{ name: "token", secret_ref: "cluster-token" }],
		});
		// 删除之前，源预设的引用已经去掉（不然删除会被它挡住，测不到副本）。
		await query("update run_presets set secret_refs = '{}' where id = $1", [preset.id]);
		// 持锁的连接取的是复制取的那一种共享锁，再在同一个事务里写下副本（复制已经读到的源预设：引用 cluster-token）。
		const res = await whileHolding(
			SHARED,
			() => api.delete("/projects/default/secrets/cluster-token"),
			(holder) =>
				holder.query(
					`insert into run_presets (id, orchestration_id, name, values, secret_refs, created_at, updated_at, updated_by)
					values (gen_random_uuid(), $1, '副本', '{}', '{"token": "cluster-token"}', now(), now(), 'tester')`,
					[id],
				),
		);
		expect(res.status, await res.clone().text()).toBe(409);
		const error = ((await res.json()) as { error: { code: string; details: unknown } }).error;
		expect(error.code).toBe("secret_in_use");
		expect(error.details).toEqual([expect.objectContaining({ preset: "副本", param: "token" })]);
		expect(await query("select name from project_secrets")).toEqual([{ name: "cluster-token" }]);
		expect(await dangling()).toEqual([]);
	});
});
