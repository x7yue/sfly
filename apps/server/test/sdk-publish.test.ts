// 真实的 sfly CLI（Python，uv 运行）构建并发布节点包到测试控制面。
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TestAccounts } from "./support/credentials.js";
import { sfly } from "./support/sfly-cli.js";
import { makeTempDir } from "./support/temp-dir.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

describe("sfly publish → 控制面", () => {
	let cp: TestControlPlane;
	let project: string;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		project = await makeTempDir("sfly-project-");
		await mkdir(join(project, "src", "demo_e2e"), { recursive: true });
		await writeFile(
			join(project, "pyproject.toml"),
			'[project]\nname = "demo-e2e"\nversion = "0.1.0"\ndependencies = ["requests>=2"]\n',
		);
		await writeFile(join(project, "src", "demo_e2e", "__init__.py"), "");
		await writeFile(
			join(project, "src", "demo_e2e", "echo.py"),
			[
				"from sfly import Context, node",
				"",
				'@node(title="回显", outputs=["text"])',
				"def echo(ctx: Context, text: str, times: int = 1) -> dict:",
				'    return {"text": text * times}',
				"",
			].join("\n"),
		);
	}, 120_000);

	afterAll(async () => {
		await cp?.close();
		if (project) await rm(project, { recursive: true, force: true });
	});

	it("构建并发布后，控制面能查到节点类型元信息，sha256 与归档一致；重复发布被拒绝", async () => {
		const first = await sfly(["publish", project, "--server", cp.httpUrl]);
		// 不断言 stderr 为空：并发跑测试时 uv 可能往 stderr 打等待锁之类的提示（疑为 #11 记录的偶发失败的原因，未复现）。
		expect(first.code, first.stderr).toBe(0);

		const version = (await (
			await cp.fetch("/projects/default/packages/demo-e2e/versions/0.1.0")
		).json()) as {
			sha256: string;
			metadata: unknown;
		};
		expect(version.metadata).toEqual({
			name: "demo-e2e",
			version: "0.1.0",
			requires_python: ">=3.10",
			// 项目没写 [tool.sfly] requires-sdk：用构建时 SDK 的版本（与控制面同版本）作为下限（#79）。
			requires_sdk: `>=${cp.version}`,
			nodes: [
				{
					name: "echo",
					title: "回显",
					entry: "demo_e2e.echo:echo",
					inputs: {
						type: "object",
						properties: { text: { type: "string" }, times: { type: "integer", default: 1 } },
						required: ["text"],
						order: ["text", "times"],
					},
					outputs: { type: "object", properties: { text: {} }, order: ["text"] },
					// 没有声明指标的节点类型：空的指标和图表，没有默认图表。
					metrics: [],
					charts: [],
				},
			],
		});
		expect(first.stdout).toContain(`demo-e2e@0.1.0（sha256 ${version.sha256}）`);

		const archive = new Uint8Array(
			await (
				await cp.fetch("/projects/default/packages/demo-e2e/versions/0.1.0/archive")
			).arrayBuffer(),
		);
		expect(createHash("sha256").update(archive).digest("hex")).toBe(version.sha256);

		const conflict = await sfly([
			"publish",
			join(project, "dist", "demo-e2e-0.1.0.sflypkg"),
			"--server",
			cp.httpUrl,
		]);
		expect(conflict.code).toBe(1);
		// 控制面的错误体 { error: { code, message } } 被解析成一行可读的错误。
		expect(conflict.stderr).toContain(
			"发布失败：控制面拒绝发布（HTTP 409 conflict）：" +
				"节点包 demo-e2e@0.1.0 已存在，不能覆盖已发布的版本",
		);
	}, 120_000);

	it("发布到公共项目：平台管理员的个人令牌（SFLY_API_TOKEN）通过，不带令牌 401，项目管理员的令牌 403，信息写明原因", async () => {
		const publicProject = await makeTempDir("sfly-public-project-");
		const accounts = new TestAccounts(cp.database.url);
		try {
			await mkdir(join(publicProject, "src", "demo_public"), { recursive: true });
			await writeFile(
				join(publicProject, "pyproject.toml"),
				'[project]\nname = "demo-public"\nversion = "0.3.0"\ndependencies = []\n',
			);
			await writeFile(join(publicProject, "src", "demo_public", "__init__.py"), "");
			await writeFile(
				join(publicProject, "src", "demo_public", "echo.py"),
				[
					"from sfly import Context, node",
					"",
					'@node(title="回显")',
					"def echo(ctx: Context, text: str) -> None:",
					"    ctx.log.info(text)",
					"",
				].join("\n"),
			);
			const admin = await accounts.user("root", { admin: true });
			const adminToken = await accounts.personalToken(admin, { name: "发布 sfly-std" });
			const boss = await accounts.user("boss");
			await accounts.member("default", boss, "project_admin");
			const bossToken = await accounts.personalToken(boss);
			const args = ["publish", publicProject, "--server", cp.httpUrl, "--project", "public"];

			const noToken = await sfly(args, { env: { SFLY_API_TOKEN: undefined } });
			const notAdmin = await sfly(args, { env: { SFLY_API_TOKEN: bossToken } });
			const ok = await sfly(args, { env: { SFLY_API_TOKEN: adminToken } });

			expect(noToken.code, noToken.stdout).toBe(1);
			expect(noToken.stderr).toContain("HTTP 401");
			expect(noToken.stderr).toContain("公共项目只有平台管理员能写");
			expect(notAdmin.code, notAdmin.stdout).toBe(1);
			expect(notAdmin.stderr).toContain("HTTP 403");
			expect(notAdmin.stderr).toContain("公共项目只有平台管理员能写");
			expect(ok.code, ok.stderr).toBe(0);
			expect(ok.stdout).toContain("已发布 demo-public@0.3.0 到项目 public");
			// 发布在公共项目里（任何项目都读得到），不在默认项目里。
			const row = await cp.fetch("/projects/default/packages/demo-public/versions/0.3.0");
			expect(row.status).toBe(200);
		} finally {
			await accounts.close();
			await rm(publicProject, { recursive: true, force: true });
		}
	}, 120_000);
});
