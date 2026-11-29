// 保存场景版本和删除密钥同时进行（#503 第 3 个 PR）：保存（含局部编辑）、恢复、复制场景在追加版本的事务里给新的最新版本引用的密钥
// 加共享锁，删除密钥先给这一行加排他锁、再看最新版本里的引用，两边总有一个等另一个提交。保存的事务里「密钥在不在」只认加锁的结果。
// 要守住的两句：严格保存不认可新带进来的、不存在的引用（上一个版本已有的照样带过去）；最新版本引用着的密钥删不掉。非严格保存引用了
// 没有的密钥（带提醒）是允许的。
// 删除在先：严格保存、恢复、复制各等删除提交；加锁时没有、之后才建好的密钥按没有算；保存在先：删除等保存提交。
// 等待只用来把先后定住（只看被测试自己的持锁连接挡住的会话，`support/lock-waits.ts`），断言的是结果。产品代码里没有暂停点。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { echo, orchestration, param } from "./support/chains.js";
import { FakeAgent } from "./support/fake-agent.js";
import { backendPid, blockedBy } from "./support/lock-waits.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 入口参数 token（secret，默认值引用 `ref`；不给就没有默认值）。 */
const document = (ref?: string) =>
	orchestration(
		[
			[
				{
					id: "entry",
					kind: "entry",
					params: [param("token", { secret: true, ...(ref ? { secret_ref: ref } : {}) })],
				},
				echo("a", { text: "${{ params.token }}" }),
			],
		],
		[],
	);

describe("保存场景版本和删除密钥同时进行", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let observer: pg.Client;
	const query = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) =>
		(await observer.query(sql, args)).rows as T[];

	/** 开一个持锁的连接：`lock` 给密钥 db-password 加锁，发出 `request`，等它被挡住，再在持锁的事务里做 `then`、提交，返回响应。 */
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

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		observer = new pg.Client({ connectionString: cp.database.url });
		await observer.connect();
		await publishPackage(cp, "stub", "1.0.0", { echo: ["out"] });
		await (await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" })).disconnect();
		await api.setSecret("db-password", "fake-version-lock-3c9e");
	});
	afterEach(async () => {
		await observer.end();
		await cp.close();
	});

	it("删除先拿到锁、严格保存等着：删除提交后严格保存看到引用了没有的密钥，不保存，最新版本不变", async () => {
		const id = await api.orchestrationWith(document());
		const res = await whileHolding(
			"select 1 from project_secrets where name = 'db-password' for update",
			() =>
				api.post(`/orchestrations/${id}/versions`, {
					base_version: 1,
					document: document("db-password"),
					strict: true,
				}),
			// 直接删掉这一行，绕过了删除时看引用的检查：相当于删除看引用时，还没有版本引用它。
			(holder) => holder.query("delete from project_secrets where name = 'db-password'"),
		);
		const text = await res.text();
		expect(res.status, text).toBe(400);
		const error = (
			JSON.parse(text) as {
				error: { code: string; details: { warnings: Array<{ code: string }> } };
			}
		).error;
		expect(error.code).toBe("strict_warnings");
		expect(error.details.warnings.map((w) => w.code)).toContain("secret_ref_unknown");
		expect(await api.headVersion(id)).toBe(1);
	});

	it("加锁时没有、之后才建好的密钥不算有：严格保存的加锁停在另一个密钥上时建好 api-key，严格保存照样看到引用了没有的 api-key，不保存", async () => {
		const id = await api.orchestrationWith(document());
		// token 引用已有的 db-password，key 引用还没有的 api-key。
		const both = document("db-password");
		both.nodes[0] = {
			...both.nodes[0],
			params: [
				param("token", { secret: true, secret_ref: "db-password" }),
				param("key", { secret: true, secret_ref: "api-key" }),
			],
		} as (typeof both.nodes)[number];
		const res = await whileHolding(
			"select 1 from project_secrets where name = 'db-password' for update",
			() =>
				api.post(`/orchestrations/${id}/versions`, {
					base_version: 1,
					document: both,
					strict: true,
				}),
			// 严格保存的加锁语句停在 db-password 上，开始时看不到 api-key；这时建好它（另一个连接，已提交），再放开 db-password。
			() => api.setSecret("api-key", "fake-version-lock-late-71d2"),
		);
		const text = await res.text();
		expect(res.status, text).toBe(400);
		const error = (
			JSON.parse(text) as {
				error: { code: string; details: { warnings: Array<{ code: string; input: string }> } };
			}
		).error;
		expect(error.code).toBe("strict_warnings");
		expect(error.details.warnings).toEqual([
			expect.objectContaining({ code: "secret_ref_unknown", input: "key" }),
		]);
		expect(await api.headVersion(id)).toBe(1);
		// 没保存，所以 api-key 没被引用，删得掉。
		expect((await api.delete("/projects/default/secrets/api-key")).status).toBe(204);
	});

	it("删除先拿到锁、恢复和复制场景等着：删除提交后才写下新版本，新版本里的引用指向已经没有的密钥，和先删后做一样，触发前的预检阻断", async () => {
		const id = await api.orchestrationWith(document("db-password"));
		await api.saveVersion(id, document());
		const lockFirst = "select 1 from project_secrets where name = 'db-password' for update";
		const drop = (holder: pg.Client) =>
			holder.query("delete from project_secrets where name = 'db-password'");
		const restored = await whileHolding(
			lockFirst,
			() => api.postEmpty(`/orchestrations/${id}/versions/1/restore`),
			drop,
		);
		expect(restored.ok, await restored.clone().text()).toBe(true);
		expect(await api.headVersion(id)).toBe(3);
		await api.setSecret("db-password", "fake-version-lock-3c9e");
		const copied = await whileHolding(
			lockFirst,
			() => api.post(`/orchestrations/${id}/copy`, { name: "副本" }),
			drop,
		);
		const text = await copied.text();
		expect(copied.ok, text).toBe(true);
		const copy = (JSON.parse(text) as { id: string }).id;
		for (const scenario of [id, copy]) {
			const preflight = await api.getJson<{ problems: Array<{ code: string }> }>(
				`/orchestrations/${scenario}/preflight`,
			);
			expect(preflight.problems.map((p) => p.code)).toContain("secret_ref_unknown");
		}
	});

	it("保存先拿到锁、删除等着：新版本写下、提交之后，删除看得到最新版本里的引用，409 secret_in_use，密钥还在", async () => {
		const id = await api.orchestrationWith(document());
		// 持锁的连接取的是保存取的那一种共享锁，再在同一个事务里写下引用这个密钥的新版本、改最新版本号（保存要写的那一步）。
		const res = await whileHolding(
			"select 1 from project_secrets where name = 'db-password' for share",
			() => api.delete("/projects/default/secrets/db-password"),
			async (holder) => {
				await holder.query(
					`insert into orchestration_versions (id, orchestration_id, number, document, author, created_at)
					values (gen_random_uuid(), $1, 2, $2::jsonb, 'tester', now())`,
					[id, JSON.stringify(document("db-password"))],
				);
				await holder.query("update orchestrations set head_version = 2 where id = $1", [id]);
			},
		);
		const text = await res.text();
		expect(res.status, text).toBe(409);
		const error = (JSON.parse(text) as { error: { code: string; details: unknown } }).error;
		expect(error.code).toBe("secret_in_use");
		expect(error.details).toEqual([
			expect.objectContaining({ kind: "version", scenario_id: id, version: 2, param: "token" }),
		]);
		expect(await query("select name from project_secrets")).toEqual([{ name: "db-password" }]);
	});
});
