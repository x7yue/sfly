// 视觉回归：项目密钥页与项目设置。基线在 e2e/__screenshots__/visual-project-settings.spec.ts（见 playwright.config.ts）。
// 数据都是确定的：手动时钟、固定的浏览器时间与时区、内容相同的节点包归档、固定的控制面对外地址、版本号与最低 Agent 版本。
import { bearer, TestAccounts } from "../../server/test/support/credentials.js";
import { expect, test } from "./fixtures";

test.use({
	controlPlaneOptions: {
		publicHttpUrl: "http://sfly.example:8080",
		version: "0.1.0",
		minAgentVersion: "0.0.0",
	},
});

test("项目密钥页：列表只有名字、最后设置的时间和人（#503）", async ({
	page,
	controlPlane,
	clock,
}) => {
	const set = async (name: string, value: unknown) => {
		const res = await controlPlane.fetch(`/projects/default/secrets/${name}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ value }),
		});
		expect(res.status).toBe(201);
	};
	await set("db-password", "fake-visual-secret");
	clock.advance(60_000);
	await set("api-token", { token: "fake-visual-token" });
	await page.goto("/projects/default/secrets");
	await expect(page.locator('[data-secret="db-password"]')).toBeVisible();
	await expect(page).toHaveScreenshot("project-secrets.png");
});

test("项目设置：成员（项目管理员看到的改角色、移除）和平台管理员的操作（#499）", async ({
	page,
	controlPlane,
	clock,
}) => {
	const accounts = new TestAccounts(controlPlane.database.url);
	try {
		for (const [login, role] of [
			["xiaoming", "editor"],
			["xiaohong", "read_only"],
		] as const) {
			await accounts.member("default", await accounts.userNamed(login), role);
		}
		await accounts
			.user("stopped", { displayName: "停用的人", disabled: true })
			.then((id) => accounts.member("default", id, "read_only"));
		const root = bearer(
			await accounts.personalToken(await accounts.userNamed("root", { admin: true }), {
				name: "巡检脚本",
			}),
		);
		const write = async (method: string, path: string, body: unknown) => {
			clock.advance(60_000);
			const res = await controlPlane.fetch(path, {
				method,
				credentials: "omit",
				headers: { ...root, "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			return res.status;
		};
		expect(await write("POST", "/projects/default/orchestrations", { name: "巡检" })).toBe(201);
		expect(await write("PUT", "/projects/default/members/xiaohong", { role: "editor" })).toBe(200);
		expect(await write("PUT", "/projects/default/members/nobody", { role: "editor" })).toBe(404);
	} finally {
		await accounts.close();
	}
	// 状态码在响应之后回填：三条都有了再打开页面。
	await expect
		.poll(async () => {
			const res = await controlPlane.fetch("/projects/default/admin-actions");
			const { actions } = (await res.json()) as { actions: { status: number | null }[] };
			return actions.map((a) => a.status);
		})
		.toEqual([404, 200, 201]);
	await page.goto("/p/default/settings");
	await expect(page.locator("[data-admin-action]")).toHaveCount(3);
	await expect(page.locator("[data-admin-action]").first()).toContainText("被拒绝（404）");
	await expect(page).toHaveScreenshot("project-settings.png", { fullPage: true });
});

test("项目设置：还没有平台管理员的操作时说明只写一次（#1089）", async ({ page }) => {
	await page.goto("/p/default/settings");
	const section = page.getByRole("region", { name: "平台管理员的操作" });
	await expect(section.getByRole("region", { name: "还没有平台管理员的操作" })).toBeVisible();
	await expect(page).toHaveScreenshot("project-settings-empty.png", { fullPage: true });
});
