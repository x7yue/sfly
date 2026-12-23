import type { Page } from "@playwright/test";
import {
	packageArchive,
	packageMetadata,
	publishInit,
} from "../../server/test/support/package-archive.js";
import { signInAs } from "./agent-admin-support";
import { expect, test } from "./fixtures";

// 控制台的项目（#499 验收「控制台切换项目，各页只显示当前项目」）：地址是 `/p/<项目>/…`，顶栏的项目切换列出我能进的项目，
// 切过去留在同一页；不带项目的旧地址跳到上次用的项目，按 ID 的旧地址跳到资源所在的项目；进不了的项目、一个项目都没有时写明原因。
// 真实控制面：default 和 alpha 各有一个场景、一次运行。

const SCENARIO = { default: "默认项目的场景", alpha: "甲项目的场景" } as const;
/** 页面上显示的运行编号（前 8 位）。 */
const shortRunId = (id: string) => id.slice(0, 8);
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

	test("工作台的最近运行、节点包、飞书机器人也只显示当前项目的（验收第 4 条）", async ({
		page,
		controlPlane,
		feishu,
	}) => {
		const ok = async (res: Response, what: string) => {
			expect(res.status, `${what}: ${res.status === 201 ? "" : await res.text()}`).toBeLessThan(
				300,
			);
		};
		// alpha 多一次运行：两个项目的计数不同。
		await ok(
			await controlPlane.fetch(`/orchestrations/${ids.alpha.scenario}/runs`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ params: {} }),
			}),
			"alpha 的第二次运行",
		);
		const PACKAGE = { default: "default-checks", alpha: "alpha-checks" } as const;
		const BOT = { default: "默认群", alpha: "甲群" } as const;
		for (const project of ["default", "alpha"] as const) {
			await ok(
				await controlPlane.fetch(
					`/projects/${project}/packages`,
					publishInit(packageArchive(packageMetadata({ name: PACKAGE[project] }))),
				),
				`发布 ${PACKAGE[project]}`,
			);
			await ok(
				await controlPlane.fetch(`/projects/${project}/feishu-bots`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ name: BOT[project], webhook_url: feishu.webhookUrl(project) }),
				}),
				`登记 ${BOT[project]}`,
			);
		}
		const runs = page.getByTestId("run-summary").getByRole("table");
		const other = (project: "default" | "alpha") => (project === "default" ? "alpha" : "default");

		// 旧的地址跳到项目首页（工作台），最近运行表只有当前项目的运行。
		await page.goto("/p/default/dashboard");
		await expect(page).toHaveURL(/\/p\/default$/);
		await expect(runs).toContainText(SCENARIO.default);
		await expect(runs).not.toContainText(SCENARIO.alpha);
		await switchTo(page, "alpha");
		await expect(page).toHaveURL(/\/p\/alpha$/);
		await expect(runs.locator("tbody tr")).toHaveCount(2);
		await expect(runs).toContainText(SCENARIO.alpha);
		await expect(runs).not.toContainText(SCENARIO.default);

		for (const project of ["alpha", "default"] as const) {
			if (project === "default") await switchTo(page, "default");
			await page.getByRole("link", { name: "节点包管理" }).first().click();
			await expect(page).toHaveURL(new RegExp(`/p/${project}/packages$`));
			const packages = page.getByRole("navigation", { name: "节点包" });
			await expect(packages.getByText(PACKAGE[project])).toBeVisible();
			await expect(packages.getByText(PACKAGE[other(project)])).toHaveCount(0);

			// D-11：飞书机器人不在侧边栏里，走命令面板「跳转」。
			await page.keyboard.press("Control+k");
			const palette = page.getByRole("dialog", { name: "命令面板" });
			await palette.getByRole("combobox", { name: "命令" }).fill("飞书机器人");
			await palette.getByRole("option", { name: /飞书机器人/ }).click();
			await expect(page).toHaveURL(new RegExp(`/p/${project}/feishu-bots$`));
			const bots = page.getByRole("table", { name: "飞书机器人列表" });
			await expect(bots.getByText(BOT[project])).toBeVisible();
			await expect(bots.getByText(BOT[other(project)])).toHaveCount(0);
		}
	});

	test("按 ID 的页面打开的资源不在地址里的项目时，跳到它所在的项目，不在别的项目下显示", async ({
		page,
	}) => {
		await page.goto(`/p/default/orchestrations/${ids.alpha.scenario}`);
		await expect(page).toHaveURL(new RegExp(`/p/alpha/orchestrations/${ids.alpha.scenario}$`));
		await page.goto(`/p/default/orchestrations/${ids.alpha.scenario}/versions`);
		await expect(page).toHaveURL(
			new RegExp(`/p/alpha/orchestrations/${ids.alpha.scenario}/versions$`),
		);
		await page.goto(`/p/alpha/runs/${ids.default.run}?view=detail`);
		await expect(page).toHaveURL(new RegExp(`/p/default/runs/${ids.default.run}\\?view=detail$`));
	});

	test("切换项目时列表不显示上一个项目的行，等新项目的数据", async ({ page }) => {
		await page.goto("/p/default/orchestrations");
		await expect(page.getByText(SCENARIO.default)).toBeVisible();
		// 扣住 alpha 的场景列表：响应到之前，页面上不能还是 default 的场景。
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		await page.route("**/api/projects/alpha/orchestrations?**", async (route) => {
			await held;
			await route.continue();
		});
		await page.route("**/api/projects/alpha/orchestrations", async (route) => {
			await held;
			await route.continue();
		});
		await switchTo(page, "alpha");
		await expect(page).toHaveURL(/\/p\/alpha\/orchestrations$/);
		await expect(page.getByText(SCENARIO.default)).toHaveCount(0);
		release();
		await expect(page.getByText(SCENARIO.alpha)).toBeVisible();
	});

	test("换了项目（含浏览器后退），上一个项目里开着的弹窗和填了一半的表单都丢掉", async ({
		page,
	}) => {
		await page.goto("/p/default/secrets");
		await switchTo(page, "alpha");
		await expect(page).toHaveURL(/\/p\/alpha\/secrets$/);
		await page.getByRole("button", { name: "设置密钥" }).first().click();
		const dialog = page.getByRole("dialog", { name: "设置项目密钥" });
		await dialog.getByLabel("名字").fill("给-alpha-的");
		await page.goBack();
		await expect(page).toHaveURL(/\/p\/default\/secrets$/);
		await expect(dialog).toHaveCount(0);
		await page.getByRole("button", { name: "设置密钥" }).first().click();
		await expect(page.getByRole("dialog", { name: "设置项目密钥" }).getByLabel("名字")).toHaveValue(
			"",
		);
	});

	test("核对归属的读取先失败后成功、资源在别的项目：不在地址里的项目下显示编辑器，跳到资源所在的项目", async ({
		page,
	}) => {
		// 前 3 次（路由提前核对的那一次读取连重试）都是 503，之后放行：页面自己读到时才知道它在 alpha。
		let failures = 0;
		await page.route(`**/api/orchestrations/${ids.alpha.scenario}`, async (route) => {
			if (failures < 3) {
				failures += 1;
				return route.fulfill({
					status: 503,
					contentType: "application/json",
					body: JSON.stringify({ error: { code: "unavailable", message: "暂时不可用" } }),
				});
			}
			return route.continue();
		});
		await page.goto(`/p/default/orchestrations/${ids.alpha.scenario}`);
		await expect(page).toHaveURL(new RegExp(`/p/alpha/orchestrations/${ids.alpha.scenario}$`), {
			timeout: 15_000,
		});
		expect(failures).toBe(3);
		await expect(page.getByRole("button", { name: /保存/ })).toBeVisible();
	});

	test("核对归属的读取一直失败：停在可以重试的错误页，没有保存、运行的按钮", async ({ page }) => {
		await page.route(`**/api/orchestrations/${ids.default.scenario}`, (route) =>
			route.fulfill({
				status: 503,
				contentType: "application/json",
				body: JSON.stringify({ error: { code: "unavailable", message: "暂时不可用" } }),
			}),
		);
		await page.goto(`/p/default/orchestrations/${ids.default.scenario}`);
		await expect(page.getByRole("alert")).toContainText("暂时不可用", { timeout: 15_000 });
		await expect(page.getByRole("button", { name: "重试" })).toBeVisible();
		await expect(page.getByRole("button", { name: /保存/ })).toHaveCount(0);
		await expect(page.getByRole("button", { name: /运行/ })).toHaveCount(0);
		await expect(page).toHaveURL(new RegExp(`/p/default/orchestrations/${ids.default.scenario}$`));
	});

	test("画布带进来的运行（?run=）不是这个场景的：别的项目的、同一个项目里别的场景的，都不叠加，写明原因", async ({
		page,
		controlPlane,
	}) => {
		const post = async (path: string, body: unknown) => {
			const res = await controlPlane.fetch(path, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			expect(res.status, path).toBeLessThan(300);
			return (await res.json()) as { id: string };
		};
		const other = await post("/projects/default/orchestrations", { name: "默认项目的另一个场景" });
		await post(`/orchestrations/${other.id}/versions`, {
			base_version: 0,
			document: { nodes: [{ id: "entry", kind: "entry", params: [] }], edges: [], packages: {} },
		});
		const otherRun = await post(`/orchestrations/${other.id}/runs`, { params: {} });
		for (const runId of [ids.alpha.run, otherRun.id]) {
			await page.goto(`/p/default/orchestrations/${ids.default.scenario}?run=${runId}`);
			await expect(page.getByTestId("canvas-run")).toContainText("这次运行不属于这个场景");
			await expect(page.getByText(shortRunId(runId))).toHaveCount(0);
		}
		// 是这个场景的运行照常叠加。
		await page.goto(`/p/default/orchestrations/${ids.default.scenario}?run=${ids.default.run}`);
		await expect(page.getByTestId("canvas-run")).toContainText(shortRunId(ids.default.run));
	});

	test("浏览器后退换了项目：新建场景弹窗、运行抽屉都关了，重新打开是空的", async ({ page }) => {
		await page.goto("/p/alpha/orchestrations");
		await switchTo(page, "default");
		await expect(page).toHaveURL(/\/p\/default\/orchestrations$/);
		await page.keyboard.press("n");
		const create = page.getByRole("dialog", { name: "新建场景" });
		await create.getByLabel("名称").fill("填给 default 的");
		await page.goBack();
		await expect(page).toHaveURL(/\/p\/alpha\/orchestrations$/);
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await page.getByRole("button", { name: "新建场景" }).first().click();
		await expect(page.getByRole("dialog", { name: "新建场景" }).getByLabel("名称")).toHaveValue("");
		await page.keyboard.press("Escape");

		// 运行抽屉：在 default 的场景编排页打开 default 场景的运行抽屉，后退回 alpha，抽屉没了。
		await page.goto("/p/alpha/orchestrations");
		await switchTo(page, "default");
		await expect(page).toHaveURL(/\/p\/default\/orchestrations$/);
		await page
			.getByRole("article", { name: SCENARIO.default })
			.getByRole("button", { name: "运行" })
			.click();
		await expect(page.getByRole("dialog", { name: `运行 · ${SCENARIO.default}` })).toBeVisible();
		await page.goBack();
		await expect(page).toHaveURL(/\/p\/alpha\/orchestrations$/);
		await expect(page.getByRole("dialog")).toHaveCount(0);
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
