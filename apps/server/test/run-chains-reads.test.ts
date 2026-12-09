// 取消含子流程的运行（engine/run-chains.ts）：取子流程个数不同的两种运行对照，比较取消时读链实例表返回的行数。
// 包住 `pg.Client.prototype.query`（控制面和测试在同一个进程）。
// 测试里每一步提交之前的核对（SFLY_VERIFY_RUN_CHAINS）自己也要读库，这里关掉。
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VERIFY_RUN_CHAINS_ENV } from "../src/engine/run-chains.js";
import { ApiClient } from "./support/api-client.js";
import { echo, orchestration, spawn } from "./support/chains.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const subflow = (id: string) => [
	{ id, kind: "subflow_entry", name: id, params: [] },
	{ ...echo(`${id}-e`), agent: "agent-b" },
];

/** 主链 entry 下面 k 个子流程，每个子流程有一个 echo 节点，派给没有连上的 Agent（任务一直排队）。 */
const scenario = (k: number) =>
	orchestration(
		[
			[
				{ id: "entry", kind: "entry", params: [] },
				...Array.from({ length: k }, (_, i) => spawn(`x${i + 1}`)),
			],
			...Array.from({ length: k }, (_, i) => subflow(`sub${i + 1}`)),
		],
		Array.from({ length: k }, (_, i): [string, string] => [`x${i + 1}`, `sub${i + 1}`]),
	);

describe("取消含子流程的运行：读链实例表", () => {
	let cp: TestControlPlane;
	let api: ApiClient;

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		const offline = await FakeAgent.connect(cp.grpcUrl, { name: "agent-b" });
		await offline.disconnect();
	});
	afterEach(async () => {
		await cp.close();
	});

	/** 取消一个含 k 个子流程的运行：读链实例表返回的行数。 */
	async function rowsRead(k: number): Promise<number> {
		const runId = await api.triggerOk(await api.orchestrationWith(scenario(k)));
		const original = pg.Client.prototype.query as unknown as (...args: unknown[]) => unknown;
		let rows = 0;
		const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
			this: pg.Client,
			...args: unknown[]
		) {
			const first = args[0];
			const text = typeof first === "string" ? first : ((first as { text?: string }).text ?? "");
			const result = original.apply(this, args);
			if (/^\s*select\b/i.test(text) && /from "chain_instances"/.test(text)) {
				return Promise.resolve(result).then((r) => {
					rows += (r as { rows?: unknown[] }).rows?.length ?? 0;
					return r;
				});
			}
			return result;
		} as never);
		try {
			const view = await api.cancelOk(runId);
			expect(view.status).toBe("cancelled");
		} finally {
			spy.mockRestore();
		}
		return rows;
	}

	it("取消含子流程的运行：链实例只在建账本时读取", async () => {
		const verify = process.env[VERIFY_RUN_CHAINS_ENV];
		delete process.env[VERIFY_RUN_CHAINS_ENV];
		try {
			const small = await rowsRead(4);
			const large = await rowsRead(16);
			expect(small).toBeGreaterThan(0);
			expect(large / small).toBeLessThan(6);
		} finally {
			if (verify !== undefined) process.env[VERIFY_RUN_CHAINS_ENV] = verify;
		}
	}, 60_000);
});
