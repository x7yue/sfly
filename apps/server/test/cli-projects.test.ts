// 命令行的项目（#499 验收「命令行 --project、SFLY_PROJECT」）：真实控制面和数据库，真实的 sfly 命令。用户是 default 和 alpha 的成员，
// 两个项目各有一个场景：`sfly project list` 列出两个项目和角色；`SFLY_PROJECT` 选项目，`scenario list` 只看到那个项目的；
// 凭据文件里记下的项目（`sfly login` 写的、`sfly project use` 换的）在没有 `SFLY_PROJECT` 时生效，`SFLY_PROJECT` 优先。
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bearer, TestAccounts } from "./support/credentials.js";
import { sfly } from "./support/sfly-cli.js";
import { makeTempDir } from "./support/temp-dir.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

describe("命令行用哪个项目", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let token: string;
	let userId: string;

	const run = (args: string[], env: Record<string, string | undefined> = {}) =>
		sfly([...args, "--server", cp.httpUrl], { env: { SFLY_API_TOKEN: token, ...env } });
	const scenarios = async (env: Record<string, string | undefined>) => {
		const result = await run(["scenario", "list", "--json"], env);
		expect(result.code, result.stderr).toBe(0);
		return (JSON.parse(result.stdout) as { name: string }[]).map((s) => s.name);
	};

	beforeAll(async () => {
		cp = await startTestControlPlane();
		accounts = new TestAccounts(cp.database.url);
		userId = await accounts.user("cli_alice");
		await accounts.project("alpha");
		await accounts.member("default", userId, "editor");
		await accounts.member("alpha", userId, "read_only");
		token = await accounts.personalToken(userId);
		for (const project of ["default", "alpha"]) {
			const res = await cp.fetch(`/projects/${project}/orchestrations`, {
				method: "POST",
				headers: { ...bearer(await cp.users.token()), "content-type": "application/json" },
				body: JSON.stringify({ name: `${project} 的场景` }),
			});
			expect(res.status).toBe(201);
			if (project === "alpha") {
				// 给 alpha 的场景存一个版本，供 scenario edit 的用例改它。
				const { id } = (await res.json()) as { id: string };
				const saved = await cp.fetch(`/orchestrations/${id}/versions`, {
					method: "POST",
					headers: { ...bearer(await cp.users.token()), "content-type": "application/json" },
					body: JSON.stringify({
						base_version: 0,
						document: {
							nodes: [{ id: "entry", kind: "entry", params: [] }],
							edges: [],
							packages: {},
							annotations: [],
						},
					}),
				});
				expect(saved.status, await saved.clone().text()).toBe(201);
			}
		}
	});
	afterAll(async () => {
		await accounts?.close();
		await cp?.close();
	});

	it("sfly project list 列出我能进的项目和角色，标出现在用的", async () => {
		const result = await run(["project", "list", "--json"], { SFLY_PROJECT: "alpha" });
		expect(result.code, result.stderr).toBe(0);
		const listed = JSON.parse(result.stdout) as { id: string; role: string; current: boolean }[];
		expect(listed.map((p) => [p.id, p.role, p.current])).toEqual([
			["alpha", "read_only", true],
			["default", "editor", false],
		]);
		expect(result.stderr).toContain("环境变量 SFLY_PROJECT");
		const text = await run(["project", "list"]);
		expect(text.stdout).toMatch(/^\*\s+default/m);
		expect(text.stdout).toContain("只读");
	});

	it("--project 选项目，优先于 SFLY_PROJECT", async () => {
		const result = await run(["scenario", "list", "--json", "--project", "alpha"], {
			SFLY_PROJECT: "default",
		});
		expect(result.code, result.stderr).toBe(0);
		expect((JSON.parse(result.stdout) as { name: string }[]).map((s) => s.name)).toEqual([
			"alpha 的场景",
		]);
	});

	it("scenario edit 的 --project 写在操作后面也认，按名字在指定的项目里找场景并保存", async () => {
		// 这个用户平时在 alpha 是只读：局部编辑要编辑者。改完恢复，后面的用例看到的是只读。
		await accounts.member("alpha", userId, "editor");
		try {
			const result = await run(
				[
					"scenario",
					"edit",
					"alpha 的场景",
					"set",
					"entry",
					"display_name",
					"入口（alpha）",
					"--project",
					"alpha",
				],
				{ SFLY_PROJECT: "default" },
			);
			expect(result.code, result.stderr).toBe(0);
			expect(result.stdout).toContain("已保存场景「alpha 的场景」");
		} finally {
			await accounts.member("alpha", userId, "read_only");
		}
	});

	it("SFLY_PROJECT 选项目：场景列表只有那个项目的；不设时是 default", async () => {
		expect(await scenarios({})).toEqual(["default 的场景"]);
		expect(await scenarios({ SFLY_PROJECT: "alpha" })).toEqual(["alpha 的场景"]);
		// 不能进的项目和不存在一样：404。
		const denied = await run(["scenario", "list"], { SFLY_PROJECT: "nope" });
		expect(denied.code).not.toBe(0);
	});

	it("登录时记下的项目在没有 SFLY_PROJECT 时生效，sfly project use 换它，SFLY_PROJECT 优先", async () => {
		const home = await makeTempDir("sfly-home-projects-");
		const tokenId = "00000000-0000-4000-8000-000000000000";
		const file = {
			version: 1,
			servers: {
				[cp.httpUrl]: {
					token,
					token_id: tokenId,
					login_name: "cli_alice",
					name: "测试",
					saved_at: "2026-01-01T00:00:00Z",
				},
			},
		};
		await writeFile(join(home, "credentials.json"), JSON.stringify(file), { mode: 0o600 });
		// 记下的项目在凭据文件之外，每台控制面一个文件（文件名是地址的哈希），按 token_id 认登录。
		const record = join(
			home,
			"projects",
			`${createHash("sha256").update(cp.httpUrl).digest("hex").slice(0, 32)}.json`,
		);
		await mkdir(join(home, "projects"), { recursive: true });
		await writeFile(
			record,
			JSON.stringify({ server: cp.httpUrl, token_id: tokenId, project: "alpha" }),
		);
		const fromFile = { SFLY_HOME: home, SFLY_API_TOKEN: undefined };
		expect(await scenarios(fromFile)).toEqual(["alpha 的场景"]);
		expect(await scenarios({ ...fromFile, SFLY_PROJECT: "default" })).toEqual(["default 的场景"]);
		const used = await run(["project", "use", "default"], fromFile);
		expect(used.code, used.stderr).toBe(0);
		expect(await scenarios(fromFile)).toEqual(["default 的场景"]);
		const refused = await run(["project", "use", "nope"], fromFile);
		expect([refused.code, refused.stderr]).toEqual([2, expect.stringContaining("alpha、default")]);
	});
});
