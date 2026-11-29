// `sfly secret`（#503）：真实的 sfly 进程对测试控制面。值从文件读，进了控制面的密钥表、只能整个替换；
// 命令的输出里没有值；没有「管理」范围的人设置不了，错误写明要的范围。
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { echo, orchestration, param } from "./support/chains.js";
import { TestAccounts } from "./support/credentials.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { sfly } from "./support/sfly-cli.js";
import { makeTempDir } from "./support/temp-dir.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const VALUE = "fake-cli-secret-e19a5b";

describe("sfly secret → 控制面", { timeout: 60_000 }, () => {
	let cp: TestControlPlane;
	let dir: string;

	const cli = (...args: string[]) => sfly([...args, "--server", cp.httpUrl]);
	const names = async () => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			return (
				await client.query<{ name: string }>("select name from project_secrets order by name")
			).rows.map((r) => r.name);
		} finally {
			await client.end();
		}
	};

	beforeAll(async () => {
		cp = await startTestControlPlane();
		dir = await makeTempDir("sfly-cli-secret-");
	}, 120_000);
	afterAll(async () => {
		await cp?.close();
		await rm(dir, { recursive: true, force: true });
	});

	it("set（从文件读）、list、再 set 替换、delete；输出里没有值", async () => {
		const file = join(dir, "value.txt");
		await writeFile(file, VALUE);
		const set = await cli("secret", "set", "db-password", "--from-file", file);
		expect(set.code, set.stderr).toBe(0);
		expect(set.stdout).toContain("已设置项目密钥 db-password");
		expect(await names()).toEqual(["db-password"]);

		const listed = await cli("secret", "list");
		expect(listed.code, listed.stderr).toBe(0);
		expect(listed.stdout).toContain("db-password");
		const json = await cli("secret", "list", "--json");
		expect(JSON.parse(json.stdout)).toEqual([
			expect.objectContaining({ name: "db-password", updated_by: "tester" }),
		]);

		await writeFile(file, JSON.stringify({ password: VALUE }));
		const replaced = await cli("secret", "set", "db-password", "--from-file", file, "--json-value");
		expect(replaced.code, replaced.stderr).toBe(0);
		expect(await names()).toEqual(["db-password"]);

		const removed = await cli("secret", "delete", "db-password");
		expect(removed.code, removed.stderr).toBe(0);
		expect(await names()).toEqual([]);
		const missing = await cli("secret", "delete", "db-password");
		expect(missing.code).toBe(2);
		expect(missing.stderr).toContain("这个项目里没有这个密钥");

		for (const output of [set, listed, json, replaced, removed, missing]) {
			expect(output.stdout + output.stderr).not.toContain(VALUE);
		}
	});

	it("编辑者设置不了：退出码 2，错误写明要「管理」范围，什么也没存", async () => {
		const accounts = new TestAccounts(cp.database.url);
		try {
			const bob = await accounts.user("bob");
			await accounts.member("default", bob, "editor");
			const file = join(dir, "editor.txt");
			await writeFile(file, VALUE);
			const refused = await sfly(
				["secret", "set", "from-editor", "--from-file", file, "--server", cp.httpUrl],
				{ env: { SFLY_API_TOKEN: await accounts.personalToken(bob) } },
			);
			expect(refused.code).toBe(2);
			expect(refused.stderr).toContain("管理");
			expect(refused.stdout + refused.stderr).not.toContain(VALUE);
			expect(await names()).not.toContain("from-editor");
		} finally {
			await accounts.close();
		}
	});

	it("run start --secret 参数=密钥名：运行引用项目密钥，节点拿到值；run show 写出引用，不写值", async () => {
		const file = join(dir, "ref.txt");
		await writeFile(file, VALUE);
		expect((await cli("secret", "set", "api-token", "--from-file", file)).code).toBe(0);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["out"] });
		const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-ref" });
		try {
			const api = new ApiClient(cp);
			const id = await api.orchestrationWith(
				{
					...orchestration(
						[
							[
								{ id: "entry", kind: "entry", params: [param("token", { secret: true })] },
								echo("a", { text: "${{ params.token }}" }),
							],
						],
						[],
					),
					default_agent: "agent-ref",
				},
				"引用密钥的场景",
			);
			const started = await cli("run", "start", id, "--secret", "token=api-token", "--json");
			expect(started.code, started.stderr).toBe(0);
			const run = JSON.parse(started.stdout) as { id: string };
			expect((await agent.nextAssign()).inputs.text).toBe(VALUE);
			const shown = await cli("run", "show", run.id);
			expect(shown.code, shown.stderr).toBe(0);
			expect(shown.stdout).toContain("引用的项目密钥 token ← api-token");
			expect(shown.stdout + started.stdout).not.toContain(VALUE);
			const bad = await cli("run", "start", id, "--secret", "token");
			expect(bad.code).toBe(2);
			expect(bad.stderr).toContain("要写成 参数=密钥名");
		} finally {
			await agent.disconnect();
		}
	});
});
