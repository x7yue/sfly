// 复制预设、复制场景和删除密钥同时进行（#910 第 2 轮）：复制要在自己的事务里给引用的密钥行加共享锁，和新建、修改预设一样。
// 删除密钥先给这一行加排他锁、再数引用，所以两边总有一个等另一个提交：复制先锁到，删除看得到副本里的引用（409）；删除先锁到，
// 复制读不到这一行，不复制。这里用一个连接先拿住排他锁（模拟删除已经拿到锁、数过引用），让复制停在共享锁上，再删掉这一行、提交：
// 复制必须失败，库里不能留下引用没有的密钥的预设。
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { createPresetOk, presetScenario } from "./support/presets.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

describe("复制预设、复制场景和删除密钥同时进行", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	const query = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			return (await client.query(sql, args)).rows as T[];
		} finally {
			await client.end();
		}
	};
	/** 引用了项目里没有的密钥的预设（名字）。 */
	const dangling = async () =>
		(
			await query<{ name: string }>(
				`select p.name from run_presets p, jsonb_each_text(p.secret_refs) ref
				where not exists (select 1 from project_secrets s where s.name = ref.value)`,
			)
		).map((r) => r.name);

	/**
	 * 先拿住密钥 cluster-token 的排他锁，发出 `request`，等它停在这把锁上，再删掉这一行、提交，返回请求的响应。复制已经读到
	 * 源预设里的引用；直接删行绕过了删除的检查，相当于删除事务数引用时源预设的引用已经被别人去掉、提交了。
	 */
	const deleteWhileWaiting = async (request: () => Promise<Response>) => {
		const holder = new pg.Client({ connectionString: cp.database.url });
		await holder.connect();
		try {
			await holder.query("begin");
			await holder.query("select 1 from project_secrets where name = 'cluster-token' for update");
			const pending = request();
			await expect
				.poll(async () => {
					// 另开一个连接查：事务里的 pg_stat_activity 是事务开始时的快照，不会变。
					const rows = await query<{ n: number }>(
						"select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like '%project_secrets%for share%'",
					);
					return rows[0]?.n;
				})
				.toBe(1);
			await holder.query("delete from project_secrets where name = 'cluster-token'");
			await holder.query("commit");
			return await pending;
		} finally {
			await holder.end();
		}
	};

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		await (await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" })).disconnect();
		await api.setSecret("cluster-token", "fake-lock-token-2b8e");
	});
	afterEach(async () => {
		await cp.close();
	});

	it("复制预设：删除先拿到锁时复制不做，400 invalid_preset 写明是哪个密钥，没有悬空的引用", async () => {
		const id = await api.orchestrationWith(presetScenario());
		const preset = await createPresetOk(api, id, {
			name: "源",
			params: [{ name: "token", secret_ref: "cluster-token" }],
		});
		const res = await deleteWhileWaiting(() =>
			api.post(`/orchestrations/${id}/presets/${preset.id}/copy`, { name: "副本" }),
		);
		expect(res.status, await res.clone().text()).toBe(400);
		expect(await res.text()).toContain("cluster-token");
		// 只有测试自己绕过检查弄坏的源预设，没有新的副本。
		expect(await dangling()).toEqual(["源"]);
	});

	it("复制场景：删除先拿到锁时整个复制不做，409 secret_not_found，没有副本也没有悬空的引用", async () => {
		const id = await api.orchestrationWith(presetScenario(), "源场景");
		await createPresetOk(api, id, {
			name: "源",
			params: [{ name: "token", secret_ref: "cluster-token" }],
		});
		const res = await deleteWhileWaiting(() =>
			api.post(`/orchestrations/${id}/copy`, { name: "副本" }),
		);
		expect(res.status, await res.clone().text()).toBe(409);
		expect(((await res.json()) as { error: { code: string } }).error.code).toBe("secret_not_found");
		expect(await query("select id from orchestrations where name = '副本'")).toEqual([]);
		// 只有测试自己绕过检查弄坏的源预设，没有新的副本。
		expect(await dangling()).toEqual(["源"]);
	});
});
