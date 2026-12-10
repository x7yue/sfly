import type { BrowserContext, Page } from "@playwright/test";
import { AdminActionDone } from "@sfly/schema";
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
		// 没做成的写（恢复一个不存在的版本，404）也记，照旧写接口和资源。
		clock.advance(1000);
		expect(
			(
				await call(
					controlPlane,
					root,
					"POST",
					`/orchestrations/${scenario}/versions/99/restore`,
					{},
				)
			).status,
		).toBe(404);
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
			.toEqual([404, expect.any(Number), 200, 201]);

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

		// 平台管理员的操作：从新到旧四条，项目管理员自己的那次写不在里面。
		const rows = records(page).locator("[data-admin-action]");
		await expect(rows).toHaveCount(4);
		// 没做成的写没有「做了什么」：照旧写接口和资源。
		await expect(rows.nth(0)).toContainText("POST /orchestrations/:id/versions/:number/restore");
		await expect(rows.nth(0)).toContainText("被拒绝（404）");
		// 改场景的名称写明改之前、之后的名称（#1119），标出当时是只读。
		await expect(rows.nth(1)).toContainText("把场景「平台管理员建的场景」改名为「改了名字」");
		await expect(rows.nth(1)).toContainText("只读（角色不够）");
		// 加成员、建场景写明做了什么（#1089），接口和资源收进后面那个按钮的提示里。场景名是建的时候的，之后改名不跟着变。
		await expect(rows.nth(2)).toContainText("加了成员 newbie（编辑者）");
		await expect(rows.nth(2)).not.toContainText("PUT /projects/:project/members/:login_name");
		await expect(rows.nth(2)).toContainText("不是成员");
		await expect(rows.nth(2)).toContainText("做成了（200）");
		await rows.nth(2).getByRole("button", { name: "接口和资源" }).hover();
		await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
			"PUT /projects/:project/members/:login_name",
		);
		await expect(rows.nth(3)).toContainText("建了场景「平台管理员建的场景」");
		await expect(rows.nth(3).getByRole("link", { name: "平台管理员建的场景" })).toHaveAttribute(
			"href",
			`/p/${PROJECT}/orchestrations/${scenario}`,
		);
		for (const i of [0, 1, 2, 3]) {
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

	test("「做了什么」的每一种都写成一句话、写明对象（#1119）：场景、运行链到它的页面，会话只写文字，接口收在提示里", async ({
		page,
		context,
		controlPlane,
	}) => {
		await person("lead", "project_admin");
		const S = "00000000-0000-4000-8000-00000000005c";
		const C = "00000000-0000-4000-8000-0000000000c0";
		const R = "00000000-0000-4000-8000-00000000000a";
		const SE = "00000000-0000-4000-8000-0000000000e5";
		const sc = { scenario_id: S, scenario_name: "夜间回归" };
		const se = { session_id: SE, title: "改巡检节点" };
		// 每一种一条：做了什么 → 页面上的那句话。
		const cases: [AdminActionDone, string][] = [
			[{ kind: "project_created", display_name: "压测组" }, "建了项目「压测组」"],
			[{ kind: "member_added", login_name: "zhao", role: "editor" }, "加了成员 zhao（编辑者）"],
			[
				{ kind: "member_role_changed", login_name: "zhao", from: "editor", role: "read_only" },
				"把成员 zhao 从编辑者改成只读",
			],
			[
				{ kind: "member_removed", login_name: "zhao", role: "read_only" },
				"移除了成员 zhao（原来是只读）",
			],
			[{ kind: "scenario_created", scenario_id: S, name: "夜间回归" }, "建了场景「夜间回归」"],
			[
				{ kind: "scenario_version_saved", scenario_id: S, name: "夜间回归", version: 2 },
				"保存了场景「夜间回归」 v2",
			],
			[
				{ kind: "project_renamed", from: "甲组", display_name: "乙组" },
				"把项目的显示名从「甲组」改成「乙组」",
			],
			[
				{ kind: "workbench_registered", agent: "wb-2", previous: "wb" },
				"把 Agent wb-2 登记为项目的工作台（原来是 Agent wb）",
			],
			[
				{ kind: "workbench_registered", agent: "wb", previous: null },
				"把 Agent wb 登记为项目的工作台",
			],
			[{ kind: "secret_set", name: "DB_PASSWORD", created: true }, "新建了项目密钥 DB_PASSWORD"],
			[
				{ kind: "secret_set", name: "DB_PASSWORD", created: false },
				"重新设置了项目密钥 DB_PASSWORD 的值",
			],
			[{ kind: "secret_deleted", name: "DB_PASSWORD" }, "删除了项目密钥 DB_PASSWORD"],
			[
				{ kind: "token_issued", name: "巡检令牌", scopes: ["read", "run"] },
				"签发了项目令牌「巡检令牌」（范围：读、运行）",
			],
			[{ kind: "token_revoked", name: "巡检令牌" }, "吊销了项目令牌「巡检令牌」"],
			[
				{
					kind: "scenario_updated",
					scenario_id: S,
					name: "夜间回归 2",
					from_name: "夜间回归",
					changed: ["name", "description"],
				},
				"把场景「夜间回归」改名为「夜间回归 2」，改了它的说明",
			],
			[
				{
					kind: "scenario_updated",
					scenario_id: S,
					name: "夜间回归",
					from_name: null,
					changed: ["run_notification", "focus_items"],
				},
				"改了场景「夜间回归」的运行通知、关注项",
			],
			[
				{
					kind: "scenario_copied",
					scenario_id: S,
					name: "夜间回归",
					copy_id: C,
					copy_name: "夜间回归-副本",
				},
				"复制了场景「夜间回归」，副本是场景「夜间回归-副本」",
			],
			[{ kind: "scenario_archived", scenario_id: S, name: "夜间回归" }, "归档了场景「夜间回归」"],
			[
				{ kind: "scenario_unarchived", scenario_id: S, name: "夜间回归" },
				"恢复了已归档的场景「夜间回归」",
			],
			[
				{ kind: "preset_created", ...sc, name: "压测 A" },
				"给场景「夜间回归」建了运行预设「压测 A」",
			],
			[
				{ kind: "preset_updated", ...sc, name: "压测 B", from_name: "压测 A" },
				"把场景「夜间回归」的运行预设「压测 A」改名为「压测 B」",
			],
			[
				{ kind: "preset_updated", ...sc, name: "压测 B", from_name: null },
				"改了场景「夜间回归」的运行预设「压测 B」",
			],
			[
				{ kind: "preset_copied", ...sc, source_name: "压测 B", name: "压测 C" },
				"复制了场景「夜间回归」的运行预设「压测 B」，副本是「压测 C」",
			],
			[
				{ kind: "preset_deleted", ...sc, name: "压测 C" },
				"删除了场景「夜间回归」的运行预设「压测 C」",
			],
			[
				{ kind: "run_triggered", ...sc, run_id: R, version: 3 },
				"触发了场景「夜间回归」 v3 的一次运行",
			],
			[
				{ kind: "run_cancelled", ...sc, run_id: R, forced: false },
				"取消了场景「夜间回归」的一次运行",
			],
			[
				{ kind: "run_cancelled", ...sc, run_id: R, forced: true },
				"强制取消了场景「夜间回归」的一次运行",
			],
			[
				{ kind: "agent_updated_now", agent: "agent-a", terminated: 2 },
				"让 Agent agent-a 立即更新，终止了它手上的 2 个任务",
			],
			[
				{ kind: "agent_updated_now", agent: "agent-a", terminated: 0 },
				"让 Agent agent-a 立即更新（手上没有任务）",
			],
			[
				{ kind: "agent_credential_issued", agent: "agent-a", prefix: "sfly_agt_1a2b" },
				"为 Agent agent-a 签发了凭据（前缀 sfly_agt_1a2b）",
			],
			[
				{ kind: "agent_credential_revoked", agent: "agent-a", prefix: "sfly_agt_1a2b" },
				"吊销了 Agent agent-a 的凭据（前缀 sfly_agt_1a2b）",
			],
			[{ kind: "agent_disabled", agent: "agent-a" }, "停用了 Agent agent-a"],
			[{ kind: "agent_enabled", agent: "agent-a" }, "恢复了停用的 Agent agent-a"],
			[
				{ kind: "dev_agent_registered", agent: "dev-root-laptop" },
				"注册了开发 Agent dev-root-laptop",
			],
			[
				{ kind: "dev_agent_revoked", agent: "dev-root-laptop" },
				"吊销了开发 Agent dev-root-laptop 的凭据",
			],
			[{ kind: "feishu_bot_created", name: "值班群" }, "登记了飞书机器人「值班群」"],
			[
				{ kind: "feishu_bot_webhook_replaced", name: "值班群" },
				"重新设置了飞书机器人「值班群」的 Webhook 地址",
			],
			[{ kind: "feishu_bot_removed", name: "值班群" }, "删除了飞书机器人「值班群」"],
			[
				{ kind: "feishu_bot_tested", name: "值班群", ok: true },
				"给飞书机器人「值班群」发了测试消息（送达了）",
			],
			[
				{ kind: "feishu_bot_tested", name: "值班群", ok: false },
				"给飞书机器人「值班群」发了测试消息（没有送达）",
			],
			[
				{ kind: "package_published", name: "sfly-std", version: "0.3.0" },
				"发布了节点包 sfly-std 0.3.0",
			],
			[{ kind: "session_created", ...se }, "建了会话「改巡检节点」"],
			[
				{ kind: "session_project_secrets_changed", ...se, use_project_secrets: true },
				"让会话「改巡检节点」联调时可以使用项目密钥",
			],
			[
				{ kind: "session_project_secrets_changed", ...se, use_project_secrets: false },
				"让会话「改巡检节点」联调时不再使用项目密钥",
			],
			[{ kind: "session_message_sent", ...se }, "在会话「改巡检节点」里说了一句话"],
			[{ kind: "session_stopped", ...se }, "停止了会话「改巡检节点」正在做的一轮"],
			[{ kind: "session_ended", ...se }, "结束了会话「改巡检节点」"],
			[{ kind: "session_grants_replaced", ...se }, "改了会话「改巡检节点」的勾选"],
			[
				{
					kind: "session_grant_changed",
					...se,
					added: true,
					grant: "scenarios",
					item: S,
					item_name: "夜间回归",
				},
				"在会话「改巡检节点」的勾选里勾上了场景「夜间回归」",
			],
			[
				{
					kind: "session_grant_changed",
					...se,
					added: false,
					grant: "agents",
					item: "agent-a",
					item_name: "agent-a",
				},
				"在会话「改巡检节点」的勾选里去掉了 Agent agent-a",
			],
			[
				{ kind: "session_build_registered", ...se, name: "demo-checks", version: "1.0.0+sabc.1" },
				"在会话「改巡检节点」下登记了会话构建 demo-checks 1.0.0+sabc.1",
			],
			[
				{
					kind: "pending_operation_decided",
					...se,
					approved: true,
					operation: "publish",
					status: "succeeded",
				},
				"批准了会话「改巡检节点」的一条待批准的操作（发布正式版本），执行成功",
			],
			[
				{
					kind: "pending_operation_decided",
					...se,
					approved: false,
					operation: "scenario",
					status: "rejected",
				},
				"拒绝了会话「改巡检节点」的一条待批准的操作（改动勾选范围以外的场景）",
			],
		];
		// 契约里的每一种都在上面：契约加了一种而这里没有它的写法，这条先红。
		expect(new Set(cases.map(([done]) => done.kind))).toEqual(
			new Set(AdminActionDone.options.map((option) => option.shape.kind.value)),
		);
		await page.route(`**/api/projects/${PROJECT}/admin-actions*`, async (route) => {
			const actions = cases.map(([done], i) => ({
				id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
				at: "2026-12-01T00:00:00.000Z",
				user: { login_name: "root", display_name: "root" },
				route: "POST /orchestrations/:id/archive",
				resource_kind: "scenario",
				resource_id: S,
				token_name: null,
				member_role: null,
				status: 200,
				done,
			}));
			await route.fulfill({ json: { actions, before: null } });
		});
		await signIn(context, controlPlane, "lead");
		await page.goto(`/p/${PROJECT}/settings`);
		const rows = records(page).locator("[data-admin-action]");
		await expect(rows).toHaveCount(cases.length);
		for (const [i, [, text]] of cases.entries()) {
			await expect(rows.nth(i).getByRole("cell").nth(2)).toHaveText(text);
		}
		// 场景、运行链到它的页面；副本链到副本；会话没有页面，只写文字。
		const link = (kind: AdminActionDone["kind"], name: string) =>
			rows
				.nth(cases.findIndex(([done]) => done.kind === kind))
				.getByRole("link", { name, exact: true });
		await expect(link("scenario_copied", "夜间回归-副本")).toHaveAttribute(
			"href",
			`/p/${PROJECT}/orchestrations/${C}`,
		);
		await expect(link("run_triggered", "运行")).toHaveAttribute("href", `/p/${PROJECT}/runs/${R}`);
		await expect(
			rows.nth(cases.findIndex(([done]) => done.kind === "session_created")).getByRole("link"),
		).toHaveCount(0);
		// 接口和资源收在提示里。
		await rows.nth(0).getByRole("button", { name: "接口和资源" }).hover();
		await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
			"POST /orchestrations/:id/archive",
		);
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
					// 写明做了什么之前（#1089 之前）记下的记录没有这一份：照旧写接口和资源。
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
