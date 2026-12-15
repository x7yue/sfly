import { expect, test } from "./fixtures";
import { PARAM_SCENARIO } from "./run-drawer-scenario";
import { createRunPreset, setProjectSecret } from "./run-presets-support";
import { createScenario, publishPackage } from "./support";

// 运行预设引用项目密钥（#503）的视觉回归：基线放在 e2e/__screenshots__/visual-presets.spec.ts。
// 固定的浏览器环境与其它 visual-*.spec.ts 一样（见 playwright.config.ts）。
test.use({ controlPlaneOptions: { publicHttpUrl: "http://sfly.example:8080", version: "0.1.0" } });

test("运行预设：编辑表单里引用项目密钥，和列表里的显示（#503）", async ({ page, controlPlane }) => {
	await publishPackage(controlPlane);
	await setProjectSecret(controlPlane, "prod-token", "fake-visual-secret");
	await setProjectSecret(controlPlane, "host-secret", "fake-visual-host");
	const id = await createScenario(controlPlane, "巡检", PARAM_SCENARIO);
	await createRunPreset(controlPlane, id, {
		name: "生产环境",
		description: "主机和 token 都引用项目密钥",
		params: [
			{ name: "host", secret_ref: "host-secret" },
			{ name: "steps", value: 50 },
			{ name: "api_token", secret_ref: "prod-token" },
		],
	});
	await page.goto("/orchestrations");
	await page
		.getByRole("article", { name: "巡检" })
		.getByRole("button", { name: "更多操作" })
		.click();
	await page.getByRole("menuitem", { name: "运行预设…" }).click();
	const list = page.getByRole("dialog", { name: "运行预设" });
	await expect(list).toContainText("api_token = 密钥 prod-token");
	await expect(page).toHaveScreenshot("run-presets-list-secret-ref.png");
	await list.getByRole("button", { name: "编辑 生产环境" }).click();
	const form = page.getByRole("dialog", { name: "编辑运行预设" });
	await expect(form.getByRole("combobox", { name: /^api_token / })).toHaveValue("prod-token");
	await form.getByRole("checkbox", { name: "预设 dry_run" }).check();
	await expect(form.getByText("引用的密钥怎么改名、合并")).toBeVisible();
	await expect(page).toHaveScreenshot("run-presets-form-secret-ref.png");
});

test("项目密钥页：引用列写出场景、预设、参数，没有引用的写「没有引用」（#503）", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane);
	await setProjectSecret(controlPlane, "prod-token", "fake-visual-secret");
	await setProjectSecret(controlPlane, "host-secret", "fake-visual-host");
	await setProjectSecret(controlPlane, "spare-secret", "fake-visual-spare");
	const id = await createScenario(controlPlane, "巡检", PARAM_SCENARIO);
	await createRunPreset(controlPlane, id, {
		name: "生产环境",
		params: [
			{ name: "host", secret_ref: "host-secret" },
			{ name: "api_token", secret_ref: "prod-token" },
		],
	});
	await createRunPreset(controlPlane, id, {
		name: "预发环境",
		params: [{ name: "api_token", secret_ref: "prod-token" }],
	});
	await page.goto("/projects/default/secrets");
	await expect(page.locator('[data-secret="prod-token"] [data-secret-use]')).toHaveCount(2);
	await expect(page).toHaveScreenshot("project-secrets-used.png");
});
