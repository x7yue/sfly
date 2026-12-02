import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import type { SessionEventBody } from "@sfly/schema";
import { GRANTS_CREATOR_ONLY_MESSAGE } from "../../server/src/http/session-routes.js";
import { registerAgents } from "../../server/test/support/registered-agents.js";
import { grantSessionAgents, seedSession } from "../../server/test/support/sessions.js";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import { signInAs } from "./agent-admin-support";
import {
	eventAt,
	fulfillJson,
	installSessionStream,
	openPermissions,
	pushEvent,
	READY,
	sessionView,
	stubSessionDetail,
	stubSessionList,
	turnEnd,
	turnStarted,
	userMessage,
} from "./assistant-support";
import { expect, test } from "./fixtures";

// 会话的勾选（#495，控制台的界面）：助手页新建会话时勾选可以改的场景、可以用的 Agent、可以发消息的机器人，会话页增减勾选
// （只有发起人能改，别人点了控制面拒绝），会话结束之后只列出结束时勾选了什么。这一步只加勾选，不带拒绝的逻辑。

const TITLE = "给 http_check 加一个超时参数";
const opening: SessionEventBody[] = [
	{
		type: "user_message",
		message_id: randomUUID(),
		text: TITLE,
		steer: false,
		author: "tester",
		author_user_id: null,
	},
	{ type: "turn_started", turn: 1 },
];
const closing: SessionEventBody = {
	type: "turn_end",
	turn: 1,
	outcome: "completed",
	reason: "助手已完成",
	steps: 1,
	model_calls: 1,
	duration_ms: 1000,
};

/** 默认项目里一个场景（返回 ID）。 */
async function scenario(controlPlane: TestControlPlane, name: string): Promise<string> {
	const res = await controlPlane.fetch("/projects/default/orchestrations", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name }),
	});
	expect(res.status).toBe(201);
	return ((await res.json()) as { id: string }).id;
}

/** 控制面上这个会话现在的勾选（会话视图）。 */
async function storedGrants(controlPlane: TestControlPlane, id: string) {
	const view = (await (await controlPlane.fetch(`/sessions/${id}`)).json()) as {
		grants: { scenarios: { id: string }[]; agents: string[]; feishu_bots: string[] };
	};
	return {
		scenarios: view.grants.scenarios.map((s) => s.id),
		agents: view.grants.agents,
		feishu_bots: view.grants.feishu_bots,
	};
}

const NONE = { scenarios: [], agents: [], feishu_bots: [] };

/** 发起人是 `me` 的一个空闲会话。 */
function mySession(controlPlane: TestControlPlane, me: string): Promise<string> {
	return seedSession(controlPlane.database.url, {
		title: TITLE,
		status: "idle",
		createdBy: "tester",
		createdByUserId: me,
		events: [...opening, closing],
	});
}

/** 以发起人（默认的测试用户）整份改勾选，相当于另一个标签页。 */
async function putGrants(
	controlPlane: TestControlPlane,
	id: string,
	grants: { scenarios: string[]; agents: string[]; feishu_bots: string[] },
): Promise<void> {
	const res = await controlPlane.fetch(`/sessions/${id}/grants`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(grants),
	});
	expect(res.status, await res.clone().text()).toBe(200);
}

/** 默认项目里登记一个飞书机器人。 */
async function bot(controlPlane: TestControlPlane, name: string): Promise<void> {
	const res = await controlPlane.fetch("/projects/default/feishu-bots", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name, webhook_url: "https://open.feishu.cn/open-apis/bot/v2/hook/x" }),
	});
	expect(res.status, await res.clone().text()).toBe(201);
}

/** 打开一类勾选的清单，点一项（勾上或去掉），再关上清单。 */
async function toggle(page: Page, kind: "scenarios" | "agents" | "bots", name: string) {
	await page.getByTestId(`grants-${kind}-open`).click();
	await page.getByRole("option", { name, exact: true }).click();
	await page.keyboard.press("Escape");
}

const chosen = (page: Page, kind: "scenarios" | "agents" | "bots") =>
	page.getByTestId(`grants-${kind}-chosen`);

test("新建会话时勾选：请求里带着勾选（场景是 ID），没勾的类是空的；什么都不勾时不带；Agent 和机器人旁写明限制", async ({
	page,
	controlPlane,
}) => {
	const inspect = await scenario(controlPlane, "巡检");
	await registerAgents(controlPlane.database.url, ["agent-a", "agent-b"]);
	const id = await seedSession(controlPlane.database.url, {
		title: TITLE,
		status: "running",
		events: opening.slice(0, 1),
	});
	const posted: unknown[] = [];
	await stubSessionList(page, READY, [], async (route, body) => {
		posted.push(body);
		const detail = (await (await controlPlane.fetch(`/sessions/${id}`)).json()) as Record<
			string,
			unknown
		>;
		const { events: _events, has_more: _hasMore, ...view } = detail;
		await fulfillJson(route, 201, view);
	});
	await page.goto("/sessions");
	// 默认收成一行摘要（#1083）：四组现在是什么，没有勾选 Agent 时写明后果；勾选和说明都不在页面上。
	const summary = page.getByTestId("grants-summary-line");
	await expect(summary).toHaveText(
		"密钥：不用 · 场景：只改会话自己建的 · Agent：没有勾选，触发运行要人批准 · 机器人：不发消息",
	);
	await expect(page.getByTestId("grants-agents")).toHaveCount(0);
	// 键盘：Tab 到「修改」，Enter 展开。
	await page.getByTestId("grants-summary-toggle").focus();
	await page.keyboard.press("Enter");
	await expect(page.getByTestId("grants-summary-toggle")).toHaveAttribute("aria-expanded", "true");
	await expect(chosen(page, "scenarios")).toHaveText("没有勾选");
	// Agent 和机器人的勾选旁写明限制（#495）：会话触发的运行只能用勾选了的 Agent、只往勾选了的机器人发消息。
	await expect(page.getByTestId("grants-agents")).toContainText(
		"助手触发的运行只能用这里勾选了的 Agent",
	);
	await expect(page.getByTestId("grants-bots")).toContainText(
		"助手触发的运行只往这里勾选了的机器人发消息",
	);
	await toggle(page, "scenarios", "巡检");
	await toggle(page, "agents", "agent-b");
	await expect(chosen(page, "scenarios")).toHaveText("巡检");
	await expect(chosen(page, "agents")).toHaveText("agent-b");
	await expect(chosen(page, "bots")).toHaveText("没有勾选");
	await expect(summary).toHaveText(
		"密钥：不用 · 场景：另加勾选的 1 个 · Agent：agent-b · 机器人：不发消息",
	);
	await page.getByRole("textbox", { name: "要做什么？" }).fill(TITLE);
	await page.getByRole("button", { name: "开始" }).click();
	await expect(page).toHaveURL(new RegExp(`/sessions/${id}$`));
	expect(posted).toEqual([
		{
			text: TITLE,
			use_project_secrets: false,
			grants: { scenarios: [inspect], agents: ["agent-b"], feishu_bots: [] },
		},
	]);
});

test("会话页：发起人增减勾选，控制面跟着变，刷新之后还在", async ({ page, controlPlane }) => {
	await scenario(controlPlane, "巡检");
	await registerAgents(controlPlane.database.url, ["agent-a", "agent-b"]);
	const { id: me } = await controlPlane.users.user();
	const id = await seedSession(controlPlane.database.url, {
		title: TITLE,
		status: "idle",
		createdBy: "tester",
		createdByUserId: me,
		events: [...opening, closing],
	});
	await page.goto(`/sessions/${id}`);
	await openPermissions(page);
	await expect(chosen(page, "agents")).toHaveText("没有勾选");
	await toggle(page, "agents", "agent-a");
	await expect(chosen(page, "agents")).toHaveText("agent-a");
	await expect.poll(async () => (await storedGrants(controlPlane, id)).agents).toEqual(["agent-a"]);
	await toggle(page, "agents", "agent-b");
	await expect
		.poll(async () => (await storedGrants(controlPlane, id)).agents)
		.toEqual(["agent-a", "agent-b"]);
	await page.reload();
	await openPermissions(page);
	await expect(chosen(page, "agents")).toHaveText("agent-a、agent-b");

	// 去掉一项。
	await toggle(page, "agents", "agent-a");
	await expect.poll(async () => (await storedGrants(controlPlane, id)).agents).toEqual(["agent-b"]);
	await expect(chosen(page, "agents")).toHaveText("agent-b");
});

test("不是发起人：控制面 403，写明原因，勾选回到原来的样子", async ({ page, controlPlane }) => {
	await registerAgents(controlPlane.database.url, ["agent-a"]);
	const { id: me } = await controlPlane.users.user();
	const id = await mySession(controlPlane, me);
	await signInAs(page.context(), controlPlane, { login: "other_editor", role: "editor" });
	await page.goto(`/sessions/${id}`);
	await openPermissions(page);
	const refused = page.waitForResponse(
		(res) => res.url().endsWith(`/sessions/${id}/grants/add`) && res.request().method() === "POST",
	);
	await toggle(page, "agents", "agent-a");
	expect((await refused).status()).toBe(403);
	await expect(page.getByRole("alert").filter({ hasText: "勾选没有改成" })).toHaveText(
		`勾选没有改成：${GRANTS_CREATOR_ONLY_MESSAGE}`,
	);
	await expect(chosen(page, "agents")).toHaveText("没有勾选");
	expect(await storedGrants(controlPlane, id)).toEqual(NONE);
});

test("整份替换：改 Agent 不动已勾选的场景和机器人", async ({ page, controlPlane }) => {
	const inspect = await scenario(controlPlane, "巡检");
	await registerAgents(controlPlane.database.url, ["agent-a"]);
	await bot(controlPlane, "ops");
	const { id: me } = await controlPlane.users.user();
	const id = await mySession(controlPlane, me);
	await putGrants(controlPlane, id, { scenarios: [inspect], agents: [], feishu_bots: ["ops"] });
	await page.goto(`/sessions/${id}`);
	await openPermissions(page);
	await expect(chosen(page, "scenarios")).toHaveText("巡检");
	await toggle(page, "agents", "agent-a");
	await expect
		.poll(() => storedGrants(controlPlane, id))
		.toEqual({ scenarios: [inspect], agents: ["agent-a"], feishu_bots: ["ops"] });
	await expect(chosen(page, "scenarios")).toHaveText("巡检");
	await expect(chosen(page, "bots")).toHaveText("ops");
});

test("在清单里连着点两项：一次只有一个改动在路上，最后两项都勾上", async ({
	page,
	controlPlane,
}) => {
	await registerAgents(controlPlane.database.url, ["agent-a", "agent-b"]);
	const { id: me } = await controlPlane.users.user();
	const id = await mySession(controlPlane, me);
	// 第一个提交故意慢一点：保存期间清单不能点，第二下要等它回来才落下。
	let first = true;
	await page.route(`**/sessions/${id}/grants/**`, async (route) => {
		if (first) {
			first = false;
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
		await route.continue();
	});
	await page.goto(`/sessions/${id}`);
	await openPermissions(page);
	await page.getByTestId("grants-agents-open").click();
	await page.getByRole("option", { name: "agent-a", exact: true }).click();
	await expect(page.getByRole("option", { name: "agent-b", exact: true })).toHaveAttribute(
		"aria-disabled",
		"true",
	);
	await page.getByRole("option", { name: "agent-b", exact: true }).click();
	await page.keyboard.press("Escape");
	await expect
		.poll(async () => (await storedGrants(controlPlane, id)).agents)
		.toEqual(["agent-a", "agent-b"]);
	await expect(chosen(page, "agents")).toHaveText("agent-a、agent-b");
});

test("别处刚撤掉的不会被旧页面勾回来：点一项只改这一项", async ({ page, controlPlane }) => {
	await registerAgents(controlPlane.database.url, ["agent-a", "agent-b"]);
	const { id: me } = await controlPlane.users.user();
	const id = await mySession(controlPlane, me);
	await putGrants(controlPlane, id, { scenarios: [], agents: ["agent-a"], feishu_bots: [] });
	await page.goto(`/sessions/${id}`);
	await openPermissions(page);
	await expect(chosen(page, "agents")).toHaveText("agent-a");
	// 另一个标签页撤掉了 agent-a；这个页面还显示着旧的。
	const removed = await controlPlane.fetch(`/sessions/${id}/grants/remove`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ kind: "agents", item: "agent-a" }),
	});
	expect(removed.status).toBe(200);
	await toggle(page, "agents", "agent-b");
	await expect.poll(async () => (await storedGrants(controlPlane, id)).agents).toEqual(["agent-b"]);
	// 改成之后用返回的会话视图更新显示：别处撤掉的随之消失。
	await expect(chosen(page, "agents")).toHaveText("agent-b");
});

test("候选取会话所属的项目；清单读不到时写出原因，不当作没有可以勾选的", async ({
	page,
	controlPlane,
}) => {
	await controlPlane.users.joinProject("tester", "alpha", "project_admin");
	await registerAgents(controlPlane.database.url, ["agent-default"]);
	await registerAgents(controlPlane.database.url, ["agent-alpha"], "alpha");
	const { id: me } = await controlPlane.users.user();
	const id = await seedSession(controlPlane.database.url, {
		title: TITLE,
		status: "idle",
		project: "alpha",
		createdBy: "tester",
		createdByUserId: me,
		events: [...opening, closing],
	});
	await page.route("**/projects/alpha/feishu-bots", (route) =>
		fulfillJson(route, 500, { error: { code: "internal", message: "数据库连不上" } }),
	);
	await page.goto(`/sessions/${id}`);
	await openPermissions(page);
	await page.getByTestId("grants-agents-open").click();
	await expect(page.getByRole("option", { name: "agent-alpha", exact: true })).toBeVisible();
	await expect(page.getByRole("option", { name: "agent-default", exact: true })).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("grants-bots-error")).toContainText(
		"读不到可以发消息的机器人的清单：",
	);
	await expect(page.getByTestId("grants-bots-error")).toContainText("数据库连不上");
});

test("会话已结束：不能再改，只列出结束时勾选了什么", async ({ page, controlPlane }) => {
	await registerAgents(controlPlane.database.url, ["agent-a"]);
	const id = await seedSession(controlPlane.database.url, {
		title: TITLE,
		status: "ended",
		events: [...opening, closing],
	});
	// 结束之前勾选的（结束之后接口改不了，直接写库）。
	await grantSessionAgents(controlPlane.database.url, id, ["agent-a"]);
	await page.goto(`/sessions/${id}`);
	const grants = page.getByTestId("session-grants");
	await expect(grants).toContainText("勾选（会话已结束，不能再改）");
	await expect(grants).toContainText("可以用的 Agent：agent-a");
	await expect(grants).toContainText("可以改的场景：没有勾选");
	await expect(page.getByTestId("grants-agents-open")).toHaveCount(0);
});

test("页面开着时会话结束、随后的读取失败：写原因和重试，不列任何一项；重试成功后列出服务端的最终清单", async ({
	page,
}) => {
	const view = sessionView({
		status: "idle",
		grants: { scenarios: [], agents: ["agent-old"], feishu_bots: [] },
	});
	await installSessionStream(page);
	await stubSessionDetail(page, view, [userMessage(1), turnStarted(2), turnEnd(3, "completed")]);
	await page.goto(`/sessions/${view.id}`);
	await openPermissions(page);
	await expect(chosen(page, "agents")).toHaveText("agent-old");
	// 会话结束之后的读取先失败。
	let fail = true;
	await page.route(new RegExp(`/api/sessions/${view.id}(\\?.*)?$`), (route) => {
		if (route.request().method() !== "GET") return route.fallback();
		if (fail)
			return fulfillJson(route, 500, { error: { code: "internal", message: "数据库连不上" } });
		return fulfillJson(route, 200, {
			...view,
			status: "ended",
			grants: { scenarios: [], agents: ["agent-final"], feishu_bots: [] },
			events: [],
			has_more: false,
		});
	});
	await pushEvent(page, { type: "session_ended", seq: 4, at: eventAt(), by: "alice" });
	const grants = page.getByTestId("session-grants");
	await expect(grants).toContainText("会话已结束，读不到结束时的勾选：");
	await expect(grants).toContainText("数据库连不上");
	// 不列任何一项，旧的那份也不当结束摘要。
	await expect(grants).not.toContainText("agent-old");
	await expect(grants).not.toContainText("可以用的 Agent");
	fail = false;
	await grants.getByRole("button", { name: "重试" }).click();
	await expect(grants).toContainText("勾选（会话已结束，不能再改）");
	await expect(grants).toContainText("可以用的 Agent：agent-final");
	await expect(grants).not.toContainText("agent-old");
});

test("页面开着时会话结束、读取还没回来：写正在读取，不列清单", async ({ page }) => {
	const view = sessionView({
		status: "idle",
		grants: { scenarios: [], agents: ["agent-old"], feishu_bots: [] },
	});
	await installSessionStream(page);
	await stubSessionDetail(page, view, [userMessage(1), turnStarted(2), turnEnd(3, "completed")]);
	await page.goto(`/sessions/${view.id}`);
	await openPermissions(page);
	await expect(chosen(page, "agents")).toHaveText("agent-old");
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route(new RegExp(`/api/sessions/${view.id}(\\?.*)?$`), async (route) => {
		if (route.request().method() !== "GET") return route.fallback();
		await gate;
		return fulfillJson(route, 200, {
			...view,
			status: "ended",
			grants: { scenarios: [], agents: ["agent-final"], feishu_bots: [] },
			events: [],
			has_more: false,
		});
	});
	await pushEvent(page, { type: "session_ended", seq: 4, at: eventAt(), by: "alice" });
	const grants = page.getByTestId("session-grants");
	await expect(grants).toHaveText("会话已结束，正在读取结束时的勾选…");
	release();
	await expect(grants).toContainText("可以用的 Agent：agent-final");
});

test("首屏：助手页的会话列表、会话页右栏的成果都不被勾选的说明挤下去（#1083）", async ({
	page,
	controlPlane,
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	const id = await seedSession(controlPlane.database.url, {
		title: TITLE,
		events: [...opening, closing],
	});
	await page.goto("/sessions");
	const list = page.getByRole("table", { name: "会话列表" });
	await expect(list).toBeVisible();
	expect((await list.boundingBox())?.y ?? 9999).toBeLessThan(900);

	await page.goto(`/sessions/${id}`);
	const results = page.getByRole("complementary", { name: "成果" });
	const permissions = page.getByTestId("grants-summary");
	await expect(results).toBeVisible();
	await expect(permissions).toBeVisible();
	const r = await results.boundingBox();
	const g = await permissions.boundingBox();
	expect(r && g && r.y < g.y).toBe(true);
	expect(r?.y ?? 9999).toBeLessThan(300);
	await expect(page.getByTestId("session-secrets")).toHaveCount(0);
	await openPermissions(page);
	await expect(page.getByTestId("session-secrets")).toBeVisible();
	await expect(page.getByTestId("grants-agents")).toContainText(
		"助手触发的运行只能用这里勾选了的 Agent",
	);
});
