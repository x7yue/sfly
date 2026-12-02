import type { BrowserContext, Page } from "@playwright/test";
import type { ProjectRole } from "../../server/src/db/schema.js";
import { bearer, TestAccounts } from "../../server/test/support/credentials.js";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import { expect, test } from "./fixtures";
import { expectNoUnsafeText, hostile, writtenOutOn } from "./untrusted-support";

// 项目设置（#499 验收第 2、3 条）：项目里的人都看得到成员和平台管理员在这个项目里的写操作（他不是成员时的写、角色不够时靠平台管理员
// 权限做的写，标出当时的角色）；项目管理员加人、改角色、移除，最后一位项目管理员不能降级、移除，原因照控制面的说法写；
// 没有「管理」的人看不到这些操作。真实控制面，项目 beta 是每个用例自己建的。

const PROJECT = "beta";

test.describe("项目设置", () => {
	let accounts: TestAccounts;
	const ids: Record<string, string> = {};

	/** 建一个用户（登录名、显示名都是 `login`），在 beta 里给他角色；返回他的个人令牌的请求头。 */
	const person = async (
		login: string,
		role: ProjectRole | null,
		options: { admin?: boolean; tokenName?: string } = {},
	) => {
		ids[login] = await accounts.userNamed(login, { admin: options.admin ?? false });
		if (role !== null) await accounts.member(PROJECT, ids[login], role);
		return bearer(
			await accounts.personalToken(ids[login], {
				...(options.tokenName && { name: options.tokenName }),
			}),
		);
	};
	/** 浏览器换成这个人的登录。 */
	const signIn = async (context: BrowserContext, controlPlane: TestControlPlane, login: string) => {
		await context.addCookies([
			{
				name: "sfly_login",
				value: await accounts.login(ids[login] as string),
				url: controlPlane.httpUrl,
			},
		]);
	};
	const call = async (
		controlPlane: TestControlPlane,
		headers: Record<string, string>,
		method: string,
		path: string,
		body?: unknown,
	) => {
		const res = await controlPlane.fetch(path, {
			method,
			credentials: "omit",
			headers: { ...headers, "content-type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		return { status: res.status, body: res.status === 204 ? undefined : await res.json() };
	};
	const members = (page: Page) => page.getByRole("table", { name: "成员" });
	const memberRow = (page: Page, login: string) =>
		members(page).locator(`[data-member="${login}"]`);
	const records = (page: Page) => page.getByRole("table", { name: "平台管理员的操作" });

	test.beforeEach(async ({ controlPlane }) => {
		accounts = new TestAccounts(controlPlane.database.url);
		await accounts.project(PROJECT);
	});
	test.afterEach(async () => {
		await accounts.close();
	});

	test("只读成员看得到成员和平台管理员的操作：不是成员时改场景、加成员，角色不够时的写标出当时的角色；看不到管理的操作", async ({
		page,
		context,
		controlPlane,
		clock,
	}) => {
		await person("lead", "project_admin");
		await person("viewer", "read_only");
		await person("newbie", null);
		const root = await person("root", null, { admin: true, tokenName: "巡检脚本" });
		const created = await call(controlPlane, root, "POST", `/projects/${PROJECT}/orchestrations`, {
			name: "平台管理员建的场景",
		});
		expect(created.status).toBe(201);
		const scenario = (created.body as { id: string }).id;
		// 每次写隔一秒：记录按时间从新到旧排。
		clock.advance(1000);
		expect(
			(
				await call(controlPlane, root, "PUT", `/projects/${PROJECT}/members/newbie`, {
					role: "editor",
				})
			).status,
		).toBe(200);
		// 他成了只读成员之后改场景：角色不够，靠平台管理员的权限，照样记，标出当时是只读。
		await accounts.member(PROJECT, ids.root as string, "read_only");
		clock.advance(1000);
		expect(
			(
				await call(controlPlane, root, "PATCH", `/orchestrations/${scenario}`, {
					name: "改了名字",
				})
			).status,
		).toBeLessThan(300);
		// 项目管理员自己的写（角色本来就够）不进这一页。
		const lead = bearer(await accounts.personalToken(ids.lead as string));
		expect(
			(
				await call(controlPlane, lead, "PUT", `/projects/${PROJECT}/members/newbie`, {
					role: "read_only",
				})
			).status,
		).toBe(200);
		// 状态码在响应之后回填：等三条都有结果再打开页面。
		await expect
			.poll(async () => {
				const res = await call(controlPlane, root, "GET", `/projects/${PROJECT}/admin-actions`);
				return (res.body as { actions: { status: number | null }[] }).actions.map((a) => a.status);
			})
			.toEqual([expect.any(Number), 200, 201]);

		await signIn(context, controlPlane, "viewer");
		await page.goto(`/p/${PROJECT}`);
		// 从项目切换进入项目设置。
		await page.getByRole("button", { name: /切换项目/ }).click();
		await page.getByRole("menuitem", { name: "项目设置" }).click();
		await expect(page).toHaveURL(new RegExp(`/p/${PROJECT}/settings$`));

		// 成员：每个人的角色；只读成员没有加人、改角色、移除。
		await expect(memberRow(page, "lead")).toContainText("项目管理员");
		await expect(memberRow(page, "viewer")).toContainText("只读");
		await expect(memberRow(page, "newbie")).toContainText("只读");
		await expect(memberRow(page, "root")).toContainText("只读");
		await expect(page.getByRole("button", { name: "加成员" })).toHaveCount(0);
		await expect(page.getByRole("button", { name: "移除" })).toHaveCount(0);
		await expect(page.getByRole("button", { name: "改显示名" })).toHaveCount(0);
		await expect(members(page).getByRole("combobox")).toHaveCount(0);

		// 平台管理员的操作：从新到旧三条，项目管理员自己的那次写不在里面。
		const rows = records(page).locator("[data-admin-action]");
		await expect(rows).toHaveCount(3);
		// 改场景的名称这一版没有写明做了什么：照旧写接口和资源。
		await expect(rows.nth(0)).toContainText("PATCH /orchestrations/:id");
		await expect(rows.nth(0)).toContainText("只读（角色不够）");
		// 加成员、建场景写明做了什么（#1089），接口和资源收进后面那个按钮的提示里。场景名是建的时候的，之后改名不跟着变。
		await expect(rows.nth(1)).toContainText("加了成员 newbie（编辑者）");
		await expect(rows.nth(1)).not.toContainText("PUT /projects/:project/members/:login_name");
		await expect(rows.nth(1)).toContainText("不是成员");
		await expect(rows.nth(1)).toContainText("做成了（200）");
		await rows.nth(1).getByRole("button", { name: "接口和资源" }).hover();
		await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
			"PUT /projects/:project/members/:login_name",
		);
		await expect(rows.nth(2)).toContainText("建了场景「平台管理员建的场景」");
		await expect(rows.nth(2).getByRole("link", { name: "平台管理员建的场景" })).toHaveAttribute(
			"href",
			`/p/${PROJECT}/orchestrations/${scenario}`,
		);
		for (const i of [0, 1, 2]) {
			await expect(rows.nth(i)).toContainText("root");
			await expect(rows.nth(i)).toContainText("令牌「巡检脚本」");
		}
		// 场景链到它的页面。
		await expect(rows.nth(0).getByRole("link", { name: scenario })).toHaveAttribute(
			"href",
			`/p/${PROJECT}/orchestrations/${scenario}`,
		);
	});

	test("项目管理员加人、改角色、移除；最后一位项目管理员不能降级、不能移除，原因写在页面上；他自己的写不进记录", async ({
		page,
		context,
		controlPlane,
	}) => {
		await person("lead", "project_admin");
		await person("helper", null);
		await signIn(context, controlPlane, "lead");
		await page.goto(`/p/${PROJECT}/settings`);
		await expect(memberRow(page, "lead")).toBeVisible();
		// 空状态只说还没有；说明只在小标题下面那一段（#1089）。
		await expect(page.getByRole("region", { name: "还没有平台管理员的操作" })).toHaveText(
			"还没有平台管理员的操作",
		);

		// 加人：登录名写法不对先在表单里说；没有这个用户照控制面的说法写；加上之后在列表里。
		await page.getByRole("button", { name: "加成员" }).click();
		const add = page.getByRole("dialog", { name: "加成员" });
		await add.getByLabel("登录名").fill("Helper!");
		await add.getByRole("button", { name: "加进项目" }).click();
		await expect(add.getByLabel("登录名")).toHaveAccessibleDescription(/小写字母/);
		await add.getByLabel("登录名").fill("nobody");
		await add.getByRole("button", { name: "加进项目" }).click();
		await expect(add.getByRole("alert")).toContainText("没有登录名是 nobody 的用户");
		await add.getByLabel("登录名").fill("helper");
		await add.getByLabel("角色").selectOption("read_only");
		await add.getByRole("button", { name: "加进项目" }).click();
		await expect(add).toBeHidden();
		await expect(memberRow(page, "helper")).toBeVisible();
		await expect(memberRow(page, "helper").getByRole("combobox")).toHaveValue("read_only");

		// 改角色：helper 改成编辑者。
		await memberRow(page, "helper").getByRole("combobox").selectOption("editor");
		await expect(page.getByText("已把 helper 改成编辑者")).toBeVisible();
		await expect(memberRow(page, "helper").getByRole("combobox")).toHaveValue("editor");

		// 最后一位项目管理员：降级被拒，下拉框回到原来的角色；移除也被拒，原因写在确认框里。
		await memberRow(page, "lead").getByRole("combobox").selectOption("editor");
		await expect(page.getByText(/最后一位项目管理员/).first()).toBeVisible();
		await expect(memberRow(page, "lead").getByRole("combobox")).toHaveValue("project_admin");
		await memberRow(page, "lead").getByRole("button", { name: "移除" }).click();
		const removeLead = page.getByRole("dialog", { name: "把 lead 移出项目？" });
		await removeLead.getByRole("button", { name: "移除" }).click();
		await expect(removeLead.getByRole("alert")).toContainText("最后一位项目管理员");
		await removeLead.getByRole("button", { name: "取消" }).click();

		// 移除 helper。
		await memberRow(page, "helper").getByRole("button", { name: "移除" }).click();
		await page
			.getByRole("dialog", { name: "把 helper 移出项目？" })
			.getByRole("button", { name: "移除" })
			.click();
		await expect(memberRow(page, "helper")).toHaveCount(0);

		// 改显示名：项目切换跟着变。
		await page.getByRole("button", { name: "改显示名" }).click();
		const rename = page.getByRole("dialog", { name: "改显示名" });
		await rename.getByLabel("显示名").fill("乙项目");
		await rename.getByRole("button", { name: "保存" }).click();
		await expect(page.getByRole("button", { name: /切换项目/ })).toContainText("乙项目");

		// 他是项目管理员，这些写都是角色本来就够的：记录页仍然是空的。
		await page.reload();
		// 空状态只说还没有；说明只在小标题下面那一段（#1089）。
		await expect(page.getByRole("region", { name: "还没有平台管理员的操作" })).toHaveText(
			"还没有平台管理员的操作",
		);
	});

	test("平台管理员在项目切换里建项目：标识写法不对、第一位管理员不存在都写明原因；建好跳到新项目的设置页，指定的人是项目管理员、记录页有这两条", async ({
		page,
		context,
		controlPlane,
	}) => {
		await person("root", null, { admin: true });
		await person("lead", null);
		await signIn(context, controlPlane, "root");
		await page.goto(`/p/${PROJECT}/settings`);
		await page.getByRole("button", { name: /切换项目/ }).click();
		await page.getByRole("menuitem", { name: "建项目" }).click();
		const dialog = page.getByRole("dialog", { name: "建项目" });
		await dialog.getByLabel("项目标识").fill("Bad_Id");
		await dialog.getByLabel("显示名").fill("支付线");
		await dialog.getByRole("button", { name: "建项目" }).click();
		await expect(dialog.getByLabel("项目标识")).toHaveAccessibleDescription(/小写字母/);
		await dialog.getByLabel("项目标识").fill("pay");
		await dialog.getByLabel("第一位项目管理员").fill("nobody");
		await dialog.getByRole("button", { name: "建项目" }).click();
		await expect(dialog.getByRole("alert")).toContainText("没有登录名是 nobody 的用户");
		await dialog.getByLabel("第一位项目管理员").fill("lead");
		await dialog.getByRole("button", { name: "建项目" }).click();
		await expect(dialog).toBeHidden();
		await expect(page).toHaveURL(/\/p\/pay\/settings$/);
		await expect(page.getByRole("button", { name: /切换项目/ })).toContainText("支付线");
		await expect(memberRow(page, "lead")).toContainText("项目管理员");
		// 建的人不是成员：建项目和授予管理员各记一条（#939），记录页看得到。
		const rows = records(page).locator("[data-admin-action]");
		await expect(rows).toHaveCount(2);
		// 建项目时授予别人第一位项目管理员的两条：写明做了什么（#1089）。两条同一个时刻，先后按随机的 ID，不按行比。
		await expect(records(page)).toContainText("加了成员 lead（项目管理员）");
		await expect(records(page)).toContainText("建了项目「支付线」");
	});

	test("平台管理员的操作里的令牌名、资源的定位值（飞书机器人名，库里的旧值）：看不见的字符写出来，不原样留下", async ({
		page,
		context,
		controlPlane,
	}) => {
		await person("lead", "project_admin");
		const root = await person("root", null, { admin: true, tokenName: "巡检脚本" });
		await person("m1", null);
		expect(
			(
				await call(controlPlane, root, "PUT", `/projects/${PROJECT}/members/m1`, {
					role: "read_only",
				})
			).status,
		).toBe(200);
		// 写入时过了名字的表，库里的旧值没有：拦下记录的响应，令牌名换成带控制字符的；再加一条删除飞书机器人的（定位值是机器人名）。
		await page.route(`**/api/projects/${PROJECT}/admin-actions*`, async (route) => {
			const response = await route.fetch();
			const body = (await response.json()) as { actions: Record<string, unknown>[] };
			const [first] = body.actions;
			body.actions = [
				{
					...first,
					id: "00000000-0000-4000-8000-0000000000b1",
					route: "DELETE /projects/:project/feishu-bots/:name",
					resource_kind: "feishu_bot",
					resource_id: hostile("值班群"),
					// 删除飞书机器人这一版没有写明做了什么：照旧写接口和资源。
					done: null,
				},
				...body.actions.map((a) => ({ ...a, token_name: hostile("巡检脚本") })),
			];
			await route.fulfill({ response, json: body });
		});
		await signIn(context, controlPlane, "lead");
		await page.goto(`/p/${PROJECT}/settings`);
		await expect(records(page).locator("[data-admin-action]")).toHaveCount(2);
		await expect(records(page)).toContainText("飞书机器人 值班群");
		await expect(records(page)).toContainText("令牌「巡检脚本");
		await expectNoUnsafeText(page, records(page), "平台管理员的操作：");
		expect(await writtenOutOn(page, records(page))).toContain("U+202E");
	});

	test("不是平台管理员的人看不到「建项目」", async ({ page, context, controlPlane }) => {
		await person("lead", "project_admin");
		await signIn(context, controlPlane, "lead");
		await page.goto(`/p/${PROJECT}/settings`);
		await page.getByRole("button", { name: /切换项目/ }).click();
		await expect(page.getByRole("menuitem", { name: "项目设置" })).toBeVisible();
		await expect(page.getByRole("menuitem", { name: "建项目" })).toHaveCount(0);
	});
});
