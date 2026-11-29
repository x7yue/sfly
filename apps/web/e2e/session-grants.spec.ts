import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import type { SessionEventBody } from "@sfly/schema";
import { registerAgents } from "../../server/test/support/registered-agents.js";
import { grantSessionAgents, seedSession } from "../../server/test/support/sessions.js";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import { signInAs } from "./agent-admin-support";
import { fulfillJson, READY, stubSessionList } from "./assistant-support";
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

/** 打开一类勾选的清单，点一项（勾上或去掉），再关上清单。 */
async function toggle(page: Page, kind: "scenarios" | "agents" | "bots", name: string) {
	await page.getByTestId(`grants-${kind}-open`).click();
	await page.getByRole("option", { name, exact: true }).click();
	await page.keyboard.press("Escape");
}

const chosen = (page: Page, kind: "scenarios" | "agents" | "bots") =>
	page.getByTestId(`grants-${kind}-chosen`);

test("新建会话时勾选：请求里带着勾选（场景是 ID），没勾的类是空的；什么都不勾时不带", async ({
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
	await expect(chosen(page, "scenarios")).toHaveText("没有勾选");
	await toggle(page, "scenarios", "巡检");
	await toggle(page, "agents", "agent-b");
	await expect(chosen(page, "scenarios")).toHaveText("巡检");
	await expect(chosen(page, "agents")).toHaveText("agent-b");
	await expect(chosen(page, "bots")).toHaveText("没有勾选");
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
	await expect(chosen(page, "agents")).toHaveText("没有勾选");
	await toggle(page, "agents", "agent-a");
	await expect(chosen(page, "agents")).toHaveText("agent-a");
	await expect.poll(async () => (await storedGrants(controlPlane, id)).agents).toEqual(["agent-a"]);
	await toggle(page, "agents", "agent-b");
	await expect
		.poll(async () => (await storedGrants(controlPlane, id)).agents)
		.toEqual(["agent-a", "agent-b"]);
	await page.reload();
	await expect(chosen(page, "agents")).toHaveText("agent-a、agent-b");

	// 去掉一项。
	await toggle(page, "agents", "agent-a");
	await expect.poll(async () => (await storedGrants(controlPlane, id)).agents).toEqual(["agent-b"]);
	await expect(chosen(page, "agents")).toHaveText("agent-b");
});

test("不是发起人：控制面拒绝，写明没有改成和原因，勾选回到原来的样子", async ({
	page,
	controlPlane,
}) => {
	await registerAgents(controlPlane.database.url, ["agent-a"]);
	const id = await seedSession(controlPlane.database.url, {
		title: TITLE,
		status: "idle",
		events: [...opening, closing],
	});
	await signInAs(page.context(), controlPlane, { login: "other_editor", role: "editor" });
	await page.goto(`/sessions/${id}`);
	await toggle(page, "agents", "agent-a");
	await expect(page.getByRole("alert").filter({ hasText: "勾选没有改成：" })).toBeVisible();
	await expect(chosen(page, "agents")).toHaveText("没有勾选");
	expect((await storedGrants(controlPlane, id)).agents).toEqual([]);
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
