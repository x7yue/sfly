// 升级时把运行预设里存的 secret 值搬成项目密钥（#503，ADR 0034）：启动时、开始服务之前做完。按 secret 对待的值（标记、现在声明为
// secret、已不在声明里的）各搬成一条项目密钥，预设改成引用它；普通值留在预设里。用预设触发时节点拿到的值不变。做到一半退出下次接着做，
// 做过的不再做。升级前的预设行直接写进库里（`secret_refs` 为空就是升级前的行）。值都是明显的假值。
import { randomUUID } from "node:crypto";
import { secretsApi } from "@sfly/schema";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/database.js";
import {
	movedSecretName,
	movePresetSecrets,
	namesToMove,
} from "../src/secrets/preset-secret-move.js";
import { ProjectSecrets } from "../src/secrets/project-secrets.js";
import { openVaultKey } from "../src/secrets/vault-key.js";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent } from "./support/fake-agent.js";
import { backendPid, blockedBy } from "./support/lock-waits.js";
import { publishPackage } from "./support/package-archive.js";
import { listPresets, presetScenario, triggerWithPreset } from "./support/presets.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const TOKEN = "fake-moved-token-5c1d0e";
const PIN = "fake-moved-pin-8a3f";
const GONE = "fake-moved-gone-27b9";

/** 入口参数：host（普通）、token（secret）、pin（现在是普通参数，升级前的预设里它的值带着 secret 标记）。 */
const PARAMS = [
	{ name: "host", type: "string" },
	{ name: "token", type: "string", secret: true },
	{ name: "pin", type: "string" },
];

describe("密钥名和要搬的参数", () => {
	it("名字是「场景名-预设名-参数」，不合规则的字符换成 _，最长 64 个字符；重名时加 -2、-3，加了序号也不超过 64", () => {
		expect(movedSecretName(["压测 A", "生产/集群", "token"], new Set())).toBe(
			"压测_A-生产_集群-token",
		);
		const long = "长".repeat(70);
		const first = movedSecretName([long, "p", "x"], new Set());
		expect([...first]).toHaveLength(64);
		expect(movedSecretName([long, "p", "x"], new Set([first]))).toBe(`${"长".repeat(62)}-2`);
		expect(movedSecretName(["s", "p", "x"], new Set(["s-p-x", "s-p-x-2"]))).toBe("s-p-x-3");
	});

	it("要搬的是带标记的、现在声明为 secret 的、已不在声明里的值，按名字排序；普通参数的值不搬", () => {
		const declarations = PARAMS.map((p) => ({ ...p, required: false })) as never;
		expect(
			namesToMove(
				{ values: { host: "h", token: "t", pin: "p", gone: "g" }, secretParams: ["pin"] },
				declarations,
			),
		).toEqual(["gone", "pin", "token"]);
		expect(namesToMove({ values: { host: "h" }, secretParams: [] }, declarations)).toEqual([]);
	});
});

describe("升级时搬运行预设里的 secret 值", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent | undefined;

	const query = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			return (await client.query(sql, args)).rows as T[];
		} finally {
			await client.end();
		}
	};
	/** 写一行升级前的预设：`secret_refs` 为空，secret 的值明文存在 `values` 里，`secret_params` 是标记。 */
	const oldPreset = async (
		orchestrationId: string,
		name: string,
		values: Record<string, unknown>,
		marks: string[],
	) => {
		const id = randomUUID();
		await query(
			`insert into run_presets (id, orchestration_id, name, description, values, secret_params, secret_refs,
				created_at, updated_at, updated_by)
			values ($1, $2, $3, '', $4, $5, null, now(), now(), '小红')`,
			[id, orchestrationId, name, JSON.stringify(values), marks],
		);
		return id;
	};
	const secretNames = async () =>
		secretsApi.list.response
			.parse(await api.getJson("/projects/default/secrets"))
			.secrets.map((s) => s.name);

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		await (await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" })).disconnect();
	});
	afterEach(async () => {
		await agent?.disconnect();
		agent = undefined;
		await cp.close();
	});

	it("secret 的值搬成项目密钥、预设改成引用；普通值留下；用预设触发节点拿到的值不变；库里预设行没有原值；再启动不再搬", async () => {
		const id = await api.orchestrationWith(presetScenario(PARAMS), "压测");
		// 项目里已经有和生成的名字相同的密钥：搬出来的加 -2。
		await api.setSecret("压测-生产-token", "fake-existing-0000");
		const presetId = await oldPreset(
			id,
			"生产",
			{ host: "a.example", token: TOKEN, pin: PIN, gone: GONE },
			["pin"],
		);
		await cp.restart();

		const rows = await query<{
			values: Record<string, unknown>;
			secret_refs: Record<string, string>;
			secret_params: string[];
		}>("select values, secret_refs, secret_params from run_presets where id = $1", [presetId]);
		expect(rows).toEqual([
			{
				values: { host: "a.example" },
				secret_refs: { gone: "压测-生产-gone", pin: "压测-生产-pin", token: "压测-生产-token-2" },
				secret_params: [],
			},
		]);
		expect(JSON.stringify(await query("select * from run_presets"))).not.toMatch(
			new RegExp(`${TOKEN}|${PIN}|${GONE}`),
		);
		const listed = secretsApi.list.response.parse(await api.getJson("/projects/default/secrets"));
		expect(listed.secrets.find((s) => s.name === "压测-生产-token-2")).toMatchObject({
			updated_by: "小红",
			used_by: [expect.objectContaining({ preset_id: presetId, param: "token" })],
		});

		// 已不在声明里的参数改成了引用，预设照旧失效；去掉它之后照常触发，节点拿到的值和升级前一样。
		const [view] = await listPresets(api, id);
		expect(view?.params).toEqual([
			{ name: "host", secret: false, value: "a.example" },
			{ name: "token", secret: true, secret_ref: "压测-生产-token-2" },
			{ name: "pin", secret: true, secret_ref: "压测-生产-pin" },
			{ name: "gone", secret: true, secret_ref: "压测-生产-gone" },
		]);
		expect(view?.problems.map((p) => p.param)).toEqual(["gone"]);
		const fixed = await api.patch(`/orchestrations/${id}/presets/${presetId}`, {
			params: [
				{ name: "host", value: "a.example" },
				{ name: "token", secret_ref: "压测-生产-token-2" },
				{ name: "pin", secret_ref: "压测-生产-pin" },
			],
		});
		expect(fixed.status, await fixed.clone().text()).toBe(200);
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
		const res = await triggerWithPreset(api, id, presetId, {});
		expect(res.status, await res.clone().text()).toBe(201);
		expect((await agent.nextAssign()).inputs).toMatchObject({
			host: "a.example",
			token: TOKEN,
			pin: PIN,
		});

		const before = await secretNames();
		await cp.restart();
		expect(await secretNames()).toEqual(before);
	});

	it("升级前能用的预设：搬完之后不用改，直接用它触发，节点拿到的值和升级前一样", async () => {
		const id = await api.orchestrationWith(presetScenario(PARAMS), "压测");
		const presetId = await oldPreset(id, "生产", { host: "a.example", token: TOKEN, pin: PIN }, [
			"pin",
		]);
		await cp.restart();
		const [view] = await listPresets(api, id);
		expect(view?.problems).toEqual([]);
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
		const res = await triggerWithPreset(api, id, presetId, {});
		expect(res.status, await res.clone().text()).toBe(201);
		expect((await agent.nextAssign()).inputs).toMatchObject({
			host: "a.example",
			token: TOKEN,
			pin: PIN,
		});
	});

	it("做到一半退出：已经搬过的预设不再搬，没搬的接着搬；没有 secret 值的预设只写上空的引用", async () => {
		const id = await api.orchestrationWith(presetScenario(PARAMS), "压测");
		const moved = await oldPreset(id, "已搬", { host: "h" }, []);
		await query(`update run_presets set secret_refs = '{"token": "早就有了"}' where id = $1`, [
			moved,
		]);
		const pending = await oldPreset(id, "没搬", { token: TOKEN }, []);
		const plain = await oldPreset(id, "普通", { host: "h" }, []);
		await cp.restart();

		const refs = await query<{ id: string; secret_refs: Record<string, string> }>(
			"select id, secret_refs from run_presets",
		);
		expect(Object.fromEntries(refs.map((r) => [r.id, r.secret_refs]))).toEqual({
			[moved]: { token: "早就有了" },
			[pending]: { token: "压测-没搬-token" },
			[plain]: {},
		});
		expect(await secretNames()).toEqual(["压测-没搬-token"]);
	});

	it("两次搬迁同时找到同一个预设：后拿到锁的那次看到它已经搬过，不再搬，引用不被冲掉", async () => {
		const id = await api.orchestrationWith(presetScenario(PARAMS), "压测");
		const presetId = await oldPreset(id, "生产", { host: "h", token: TOKEN }, []);
		const database = openDatabase(cp.database.url, () => {});
		const secrets = new ProjectSecrets({
			db: database.db,
			clock: cp.clock,
			key: await openVaultKey(cp.dataDir, database.db),
		});
		let counts: Array<{ presets: number; values: number }> = [];
		const holder = new pg.Client({ connectionString: cp.database.url });
		await holder.connect();
		try {
			// 先锁住这一行，让两次搬迁都已经把它列进待搬、停在它的锁上，再放开。
			const pid = await backendPid(holder);
			await holder.query("begin");
			await holder.query("select 1 from run_presets where id = $1 for update", [presetId]);
			const both = Promise.all([
				movePresetSecrets(database.db, secrets),
				movePresetSecrets(database.db, secrets),
			]);
			// 两次搬迁都停在这个连接的锁上（只看被它挡住的会话，`support/lock-waits.ts`）。
			await expect
				.poll(async () => {
					const observer = new pg.Client({ connectionString: cp.database.url });
					await observer.connect();
					try {
						return await blockedBy(observer, pid);
					} finally {
						await observer.end();
					}
				})
				.toBe(2);
			await holder.query("commit");
			counts = await both;
		} finally {
			await holder.end();
			await database.close();
		}
		const [row] = await query<{ values: unknown; secret_refs: unknown }>(
			"select values, secret_refs from run_presets where id = $1",
			[presetId],
		);
		expect(row).toEqual({ values: { host: "h" }, secret_refs: { token: "压测-生产-token" } });
		expect(await secretNames()).toEqual(["压测-生产-token"]);
		// 启动日志用的数量：只有真正提交的那一次算（一个预设、一个值），后拿到锁的那次什么都没做。
		expect(counts.map((c) => `${c.presets}/${c.values}`).sort()).toEqual(["0/0", "1/1"]);
	});
});
