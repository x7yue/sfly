// 项目密钥（#503 的第 1 个 PR，ADR 0029「密钥」）：设置、替换、删除、列名字；值加密存放、没有任何接口读回；列表和写都要「管理」，
// 写只认人的凭据；密文绑着密钥的 ID。值都是明显的假值。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { SECRET_VALUE_MAX_BYTES, secretsApi } from "@sfly/schema";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { open, seal } from "../src/secrets/seal.js";
import { VAULT_KEY_FILE } from "../src/secrets/vault-key.js";
import { TestAccounts } from "./support/credentials.js";
import { ManualClock } from "./support/manual-clock.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const VALUE = "fake-project-secret-7d3e91";

describe("项目密钥", () => {
	let cp: TestControlPlane;
	let clock: ManualClock;
	let accounts: TestAccounts;
	let alice: string;
	let admin: string;

	const send = (token: string, method: string, path: string, body?: unknown) =>
		cp.fetch(path, {
			method,
			headers: {
				authorization: `Bearer ${token}`,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	const put = (token: string, name: string, value: unknown) =>
		send(token, "PUT", `/projects/default/secrets/${encodeURIComponent(name)}`, { value });
	const list = async (token: string) => {
		const res = await send(token, "GET", "/projects/default/secrets");
		expect(res.status, await res.clone().text()).toBe(200);
		return secretsApi.list.response.parse(await res.json()).secrets;
	};
	const rows = async () => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			return (
				await client.query<{ id: string; name: string; sealed: Buffer }>(
					"select id, name, sealed from project_secrets order by name",
				)
			).rows;
		} finally {
			await client.end();
		}
	};
	const errorOf = async (res: Response) =>
		((await res.json()) as { error: { code: string; message: string } }).error;
	const decrypt = async (row: { id: string; sealed: Buffer }) =>
		JSON.parse(
			open(
				await readFile(join(cp.dataDir, VAULT_KEY_FILE)),
				`project_secret:${row.id}`,
				row.sealed,
				"测试",
			).toString("utf8"),
		) as unknown;

	beforeEach(async () => {
		clock = new ManualClock();
		cp = await startTestControlPlane({ clock });
		accounts = new TestAccounts(cp.database.url);
		alice = await accounts.user("alice", { displayName: "爱丽丝" });
		await accounts.member("default", alice, "project_admin");
		admin = await accounts.personalToken(alice);
	});
	afterEach(async () => {
		await accounts.close();
		await cp.close();
	});

	it("设置、替换、删除；列表只有名字和设置的时间、人，任何响应里都没有值", async () => {
		const created = await put(admin, "db-password", VALUE);
		const createdText = await created.text();
		expect(created.status, createdText).toBe(201);
		expect(createdText).not.toContain(VALUE);
		expect(JSON.parse(createdText)).toEqual({
			name: "db-password",
			created_at: clock.now().toISOString(),
			updated_at: clock.now().toISOString(),
			updated_by: "爱丽丝",
			used_by: [],
		});

		clock.advance(60_000);
		const replaced = await put(admin, "db-password", { user: "u", password: `${VALUE}-2` });
		const replacedText = await replaced.text();
		expect(replaced.status, replacedText).toBe(200);
		expect(replacedText).not.toContain(VALUE);
		const listed = await send(admin, "GET", "/projects/default/secrets");
		const listedText = await listed.text();
		expect(listedText).not.toContain(VALUE);
		expect(JSON.parse(listedText).secrets).toEqual([
			{
				name: "db-password",
				created_at: "2026-01-01T00:00:00.000Z",
				updated_at: "2026-01-01T00:01:00.000Z",
				updated_by: "爱丽丝",
				used_by: [],
			},
		]);
		// 替换之后库里只有一行，ID 不变，存的是新的值。
		const [row] = await rows();
		expect(row?.name).toBe("db-password");
		expect(await decrypt(row as { id: string; sealed: Buffer })).toEqual({
			user: "u",
			password: `${VALUE}-2`,
		});

		const removed = await send(admin, "DELETE", "/projects/default/secrets/db-password");
		expect(removed.status).toBe(204);
		expect(await list(admin)).toEqual([]);
		const again = await send(admin, "DELETE", "/projects/default/secrets/db-password");
		expect(again.status).toBe(404);
		expect((await errorOf(again)).code).toBe("not_found");
	});

	it("库里存的是密文：表里没有原值的明文，密文绑着密钥的 ID，换到别的 ID 上解不开", async () => {
		expect((await put(admin, "token", VALUE)).status).toBe(201);
		expect((await put(admin, "other", "x")).status).toBe(201);
		const [other, token] = await rows();
		if (!token || !other) throw new Error("少了一行");
		expect(token.sealed.includes(Buffer.from(VALUE))).toBe(false);
		expect(await decrypt(token)).toBe(VALUE);
		const key = await readFile(join(cp.dataDir, VAULT_KEY_FILE));
		expect(() => open(key, `project_secret:${other.id}`, token.sealed, "测试")).toThrow(
			expect.objectContaining({ name: "SealError", message: expect.stringContaining("解不开") }),
		);
		// 同一个值加密两次，密文不同（每次一个新的 IV）。
		expect(seal(key, "a", Buffer.from(VALUE)).equals(seal(key, "a", Buffer.from(VALUE)))).toBe(
			false,
		);
	});

	it("同名的新建撞上别人刚插入的同名一行：这一次改为替换那一行（200），库里只有一行，值按那一行的 ID 加密、解得开", async () => {
		// 别人的同名插入还没提交：这一次的查找看不到它，插入会等它提交。
		const other = new pg.Client({ connectionString: cp.database.url });
		await other.connect();
		try {
			await other.query("begin");
			await other.query(
				`insert into project_secrets (id, project_id, name, sealed, created_at, updated_at, updated_by)
				values ('00000000-0000-4000-8000-00000000abcd', 'default', 'race', '\\x00', now(), now(), '别人')`,
			);
			const pending = put(admin, "race", "mine");
			// 等这一次的插入在唯一约束上等着别人的那一行。
			await expect
				.poll(async () => {
					// 另开一个连接查：事务里的 pg_stat_activity 是事务开始时的快照，不会变。
					const watcher = new pg.Client({ connectionString: cp.database.url });
					await watcher.connect();
					try {
						const { rows: waiting } = await watcher.query(
							"select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like 'insert into \"project_secrets\"%'",
						);
						return waiting[0]?.n;
					} finally {
						await watcher.end();
					}
				})
				.toBe(1);
			await other.query("commit");
			const res = await pending;
			expect(res.status, await res.text()).toBe(200);
		} finally {
			await other.end();
		}
		const all = await rows();
		expect(all.map((r) => r.id)).toEqual(["00000000-0000-4000-8000-00000000abcd"]);
		expect(await decrypt(all[0] as { id: string; sealed: Buffer })).toBe("mine");
	});

	it("名字不合规则、值是 null、值太大：400，什么也没存", async () => {
		const badName = await put(admin, "has space", VALUE);
		expect(badName.status).toBe(400);
		expect((await errorOf(badName)).code).toBe("invalid_secret_name");
		expect((await put(admin, "nil", null)).status).toBe(400);
		const big = await put(admin, "big", "x".repeat(SECRET_VALUE_MAX_BYTES));
		expect(big.status).toBe(400);
		const error = await errorOf(big);
		expect(error.code).toBe("secret_too_large");
		expect(error.message).not.toContain("xxxx");
		expect(await rows()).toEqual([]);
		// 名字可以是任何文字的字母（迁移按场景名、预设名生成的密钥名里有中文）。
		expect((await put(admin, "巡检-生产.token_1", VALUE)).status).toBe(201);
	});

	it("列表和写都要「管理」：编辑者、只读成员看不到也改不了；项目令牌、会话令牌改不了；项目管理员的个人令牌可以", async () => {
		expect((await put(admin, "token", VALUE)).status).toBe(201);
		const bob = await accounts.user("bob");
		await accounts.member("default", bob, "editor");
		const carol = await accounts.user("carol");
		await accounts.member("default", carol, "read_only");
		const outsiders = {
			editor: await accounts.personalToken(bob),
			readOnly: await accounts.personalToken(carol),
			projectToken: await accounts.projectToken("default"),
			// 项目管理员发起的会话的令牌：会话令牌没有「管理」。
			sessionToken: await accounts.sessionToken(alice, "default"),
		};
		for (const [who, token] of Object.entries(outsiders)) {
			for (const res of [
				await send(token, "GET", "/projects/default/secrets"),
				await put(token, "token", "changed"),
				await put(token, "new-one", "changed"),
				await send(token, "DELETE", "/projects/default/secrets/token"),
			]) {
				expect(res.status, `${who}: ${res.url}`).toBe(403);
			}
		}
		const [row] = await rows();
		expect(await decrypt(row as { id: string; sealed: Buffer })).toBe(VALUE);
		expect((await list(admin)).map((s) => s.name)).toEqual(["token"]);
	});
});
