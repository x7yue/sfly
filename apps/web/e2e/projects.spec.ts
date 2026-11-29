import type { Page } from "@playwright/test";
import { signInAs } from "./agent-admin-support";
import { expect, test } from "./fixtures";

// 控制台的项目（#499 验收「控制台切换项目，各页只显示当前项目」）：地址是 `/p/<项目>/…`，顶栏的项目切换列出我能进的项目，
// 切过去留在同一页；不带项目的旧地址跳到上次用的项目，按 ID 的旧地址跳到资源所在的项目；进不了的项目、一个项目都没有时写明原因。
// 真实控制面：default 和 alpha 各有一个场景、一次运行。

const SCENARIO = { default: "默认项目的场景", alpha: "甲项目的场景" } as const;
type Project = keyof typeof SCENARIO;

test.describe("项目", () => {
	const ids = {} as Record<Project, { scenario: string; run: string }>;

	test.beforeEach(async ({ controlPlane }) => {
		await controlPlane.users.joinProject("tester", "alpha", "project_admin");
		const call = async (method: string, path: string, body: unknown) => {
			const res = await controlPlane.fetch(path, {
				method,
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			expect(res.status, `${method} ${path}`).toBeLessThan(300);
			return (await res.json()) as { id: string };
		};
		for (const project of ["default", "alpha"] as const) {
			const { id } = await call("POST", `/projects/${project}/orchestrations`, {
				name: SCENARIO[project],
			});
			await call("POST", `/orchestrations/${id}/versions`, {
				base_version: 0,
				document: { nodes: [{ id: "entry", kind: "entry", params: [] }], edges: [], packages: {} },
			});
			const run = await call("POST", `/orchestrations/${id}/runs`, { params: {} });
			ids[project] = { scenario: id, run: run.id };
		}
	});

	/** 运行记录页的表格（场景的筛选下拉里也有场景名，只看表格）。 */
	const runTable = (page: Page) => page.getByRole("table", { name: "历史运行" });

	const switchTo = async (page: Page, project: string) => {
		await page.getByRole("button", { name: /切换项目/ }).click();
		await page.getByRole("menuitemradio", { name: new RegExp(project) }).click();
	};

	test("切换项目：留在同一页，场景编排、运行记录、控制台都只显示当前项目的", async ({ page }) => {
		await page.goto("/p/default/orchestrations");
		await expect(page.getByText(SCENARIO.default)).toBeVisible();
		await expect(page.getByText(SCENARIO.alpha)).toHaveCount(0);

		await switchTo(page, "alpha");
		await expect(page).toHaveURL(/\/p\/alpha\/orchestrations$/);
		await expect(page.getByText(SCENARIO.alpha)).toBeVisible();
		await expect(page.getByText(SCENARIO.default)).toHaveCount(0);

		await page.getByRole("link", { name: "运行记录" }).first().click();
		await expect(page).toHaveURL(/\/p\/alpha\/runs$/);
		await expect(runTable(page).getByText(SCENARIO.alpha)).toBeVisible();
		await expect(page.getByText(SCENARIO.default)).toHaveCount(0);

		await switchTo(page, "default");
		await expect(page).toHaveURL(/\/p\/default\/runs$/);
		await expect(runTable(page).getByText(SCENARIO.default)).toBeVisible();
		await expect(page.getByText(SCENARIO.alpha)).toHaveCount(0);
	});

	test("点进运行留在它的项目里；按 ID 的旧地址跳到资源所在的项目，不带项目的旧地址跳到上次用的项目", async ({
		page,
	}) => {
		await page.goto(`/runs/${ids.alpha.run}`);
		await expect(page).toHaveURL(new RegExp(`/p/alpha/runs/${ids.alpha.run}`));
		await page.goto(`/orchestrations/${ids.default.scenario}`);
		await expect(page).toHaveURL(new RegExp(`/p/default/orchestrations/${ids.default.scenario}`));

		// 上次用的是 alpha：旧的列表地址跳到它，查询参数原样带过去。
		await page.goto("/p/alpha/runs");
		await expect(runTable(page).getByText(SCENARIO.alpha)).toBeVisible();
		await page.goto("/orchestrations?q=x");
		await expect(page).toHaveURL(/\/p\/alpha\/orchestrations\?q=x$/);
		await page.goto("/");
		await expect(page).toHaveURL(/\/p\/alpha$/);
	});

	test("Agent 页按当前项目：alpha 的 Agent 只在 alpha 的页面上，在那里签发的凭据发给 alpha 的 Agent", async ({
		page,
		controlPlane,
		connectAgent,
	}) => {
		const { token } = await controlPlane.current.agentCredentials.issue("alpha" as never, "box");
		await connectAgent({ name: "box", token });
		await page.goto("/p/default/agents");
		await expect(page.getByRole("button", { name: "box 的凭据" })).toHaveCount(0);
		await switchTo(page, "alpha");
		await expect(page).toHaveURL(/\/p\/alpha\/agents$/);
		await page.getByRole("button", { name: "box 的凭据" }).click();
		const issued = page.waitForResponse(
			(res) =>
				res.request().method() === "POST" &&
				res.url().endsWith("/api/projects/alpha/agents/box/credentials"),
		);
		await page.getByRole("dialog").getByRole("button", { name: "签发新凭据" }).click();
		expect((await issued).status()).toBe(201);
		await expect(page.getByRole("dialog")).toContainText("只显示这一次");
	});

	test("进不了的项目说明原因并列出能进的；一个项目都没有时写明找谁", async ({
		page,
		context,
		controlPlane,
	}) => {
		await page.goto("/p/nope/runs");
		await expect(page.getByRole("heading", { name: "进不了项目 nope" })).toBeVisible();
		await expect(page.getByRole("link", { name: "alpha" })).toBeVisible();

		await context.clearCookies();
		await signInAs(context, controlPlane, { login: "newcomer", role: null });
		await page.goto("/");
		await expect(page.getByRole("heading", { name: "你还没有加入任何项目" })).toBeVisible();
		await expect(page.getByText("请平台管理员或项目管理员把你加进项目")).toBeVisible();
	});
});
