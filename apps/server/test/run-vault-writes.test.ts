// 引擎一步里一个运行的加密副本（#1238）：触发时创建一个主链和子流程实例，这一步的副本在提交之前写入库；
// 上游交出结果后一步里创建子流程实例，这一步的副本同样在提交之前写入库。最后写进库的内容（值集合、各链实例的 secret 参数）
// 是这一步里所有改动合起来的结果。用控制面进程里的 `RunVaults.prototype.put` 记写库的调用（控制面和测试在同一个进程）。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openRunVault, type RunVault, RunVaults } from "../src/secrets/run-vault.js";
import { VAULT_KEY_FILE } from "../src/secrets/vault-key.js";
import { ApiClient } from "./support/api-client.js";
import { echo, orchestration, param, spawn } from "./support/chains.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const TOKEN = "fake-token-5b2a7c91";
const LATE = "fake-late-3e8d40";
const K = 4;

/**
 * 主链：entry（secret 参数 token）→ x1…xK（每个创建一个子流程实例，k 取 token）→ a → y1…yK（k 取 a 的输出 code，
 * 触发时还不知道；a 交出结果的那一步里创建）。每个子流程有一个 secret 参数 k 和一个 echo 节点。
 */
const subs = Array.from({ length: 2 * K }, (_, i) => `sub${i + 1}`);
const SCENARIO = orchestration(
	[
		[
			{ id: "entry", kind: "entry", params: [param("token", { secret: true })] },
			...Array.from({ length: K }, (_, i) => spawn(`x${i + 1}`, { k: "${{ params.token }}" })),
			echo("a", { text: "go" }),
			...Array.from({ length: K }, (_, i) =>
				spawn(`y${i + 1}`, { k: "${{ nodes.a.outputs.code }}" }),
			),
		],
		...subs.map((id) => [
			{ id, kind: "subflow_entry", name: id, params: [param("k", { secret: true })] },
			echo(`${id}-e`, { text: "got ${{ params.k }}" }),
		]),
	],
	[
		...Array.from({ length: K }, (_, i): [string, string] => [`x${i + 1}`, `sub${i + 1}`]),
		...Array.from({ length: K }, (_, i): [string, string] => [`y${i + 1}`, `sub${K + i + 1}`]),
	],
);

describe("一步里一个运行的副本在提交之前写入库", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	let puts: Array<{ runId: string; vault: RunVault }>;
	let spy: { mockRestore(): void };

	beforeEach(async () => {
		puts = [];
		const original = RunVaults.prototype.put;
		spy = vi.spyOn(RunVaults.prototype, "put").mockImplementation(async function (
			this: RunVaults,
			tx,
			runId,
			vault,
		) {
			puts.push({ runId, vault: JSON.parse(JSON.stringify(vault)) as RunVault });
			return original.call(this, tx, runId, vault);
		});
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["url", "code"] });
		agent = await FakeAgent.connect(
			cp.grpcUrl,
			{ name: "agent-a", slots: 16 },
			{ clock: cp.clock },
		);
	});
	afterEach(async () => {
		await agent.disconnect();
		await cp.close();
		spy.mockRestore();
	});

	const storedVault = async (runId: string): Promise<RunVault> => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			const { rows } = await client.query<{ sealed: Buffer }>(
				"select sealed from run_vaults where run_id = $1",
				[runId],
			);
			const key = await readFile(join(cp.dataDir, VAULT_KEY_FILE));
			return openRunVault(key, runId, (rows[0] as { sealed: Buffer }).sealed);
		} finally {
			await client.end();
		}
	};

	it("触发：主链加子流程实例，这一步的副本写入库，里面有 token 一份和每个实例的 secret 参数", async () => {
		const runId = await api.triggerOk(await api.orchestrationWith(SCENARIO), { token: TOKEN });
		// 触发的那一步已经提交（接口在它提交之后才返回）。
		expect(puts.filter((p) => p.runId === runId)).toHaveLength(1);
		const vault = await storedVault(runId);
		expect(vault.values).toContain(TOKEN);
		expect(Object.values(vault.params).filter((p) => p.k === TOKEN)).toHaveLength(K);
	});

	it("上游交出结果之后：一步里创建取上游输出的子流程实例，这一步的副本同样写入库，新的 secret 值加进值集合", async () => {
		const runId = await api.triggerOk(await api.orchestrationWith(SCENARIO), { token: TOKEN });
		// 触发时派发的：a 和各个子流程里的 echo。
		const first = [];
		for (let i = 0; i < K + 1; i++) first.push(await agent.nextAssign());
		const a = first.find((t) => t.inputs.text === "go");
		if (!a) throw new Error("a 没有派发");
		const before = puts.filter((p) => p.runId === runId).length;
		expect(before).toBe(1);
		await agent.succeed(a, { url: "https://x.test/", code: LATE });
		// 这一步创建 y1…yK 的子流程实例，每个实例的 echo 都派发了。
		const second = [];
		for (let i = 0; i < K; i++) second.push(await agent.nextAssign());
		expect(second.every((t) => t.inputs.text === `got ${LATE}`)).toBe(true);
		const after = puts.filter((p) => p.runId === runId);
		expect(after.length - before).toBe(1);
		const vault = after[after.length - 1]?.vault as RunVault;
		expect(vault.values.filter((v) => v === LATE)).toHaveLength(1);
		expect(vault.values).toContain(TOKEN);
		expect(Object.values(vault.params).filter((p) => p.k === LATE)).toHaveLength(K);
		expect(Object.values(vault.params).filter((p) => p.k === TOKEN)).toHaveLength(K);
		// 库里读回来的就是最后写的那一份。
		expect(await storedVault(runId)).toEqual(vault);
	});
});
