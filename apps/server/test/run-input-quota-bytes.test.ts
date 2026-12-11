// 运行节点输入总量的初值按字节算，不按字符算。
// HTTP API + 讲真实 gRPC 的假 Agent + 真实 PostgreSQL。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultMigrationsDir } from "../src/db/database.js";
import { ApiClient } from "./support/api-client.js";
import { queryRows } from "./support/assign-size-fixture.js";
import { echo, orchestration, param } from "./support/chains.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

describe("已存输入的初值", () => {
	let cp: TestControlPlane;
	let agent: FakeAgent;
	let run: string;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		const api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 1 });
		const id = await api.orchestrationWith(
			orchestration(
				[
					[
						{ id: "entry", kind: "entry", params: [param("p")] },
						echo("a", { v: "${{ params.p }}" }),
					],
				],
				[],
			),
		);
		run = await api.triggerOk(id, { p: "汉字🙂".repeat(40) });
		await agent.nextAssign();
	}, 60_000);
	afterAll(async () => {
		await agent?.disconnect();
		await cp?.close();
	});

	it("含多字节字符的输入：初值等于字节数，大于字符数", async () => {
		const migration = await readFile(join(defaultMigrationsDir, "0054_run_quotas.sql"), "utf8");
		const fill = migration.split("--> statement-breakpoint")[1]?.trim() as string;
		await queryRows(cp.database.url, "delete from run_quotas");
		await queryRows(cp.database.url, fill);
		const [stored] = await queryRows<{ bytes: string; chars: string }>(
			cp.database.url,
			"select octet_length(inputs::text)::text as bytes, char_length(inputs::text)::text as chars from tasks where run_id = $1 and inputs is not null",
			[run],
		);
		const [quota] = await queryRows<{ n: string }>(
			cp.database.url,
			"select inputs_bytes::text as n from run_quotas where run_id = $1",
			[run],
		);
		expect(Number(stored?.bytes)).toBeGreaterThan(Number(stored?.chars));
		expect(Number(quota?.n)).toBe(Number(stored?.bytes));
	});
});
