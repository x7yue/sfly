import { randomUUID } from "node:crypto";
import type { SessionEventBody } from "@sfly/schema";
import { endSessionInDb, seedSession } from "../../server/test/support/sessions.js";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import { expect, test } from "./fixtures";

// 场景页的「谁正在改这个场景」（#495，场景视图的 `editing_sessions`）：会话勾选了场景，画布顶部写「会话「…」可以改这个场景」，
// 标题点进那个会话；会话结束之后再打开场景不再显示。名单由控制面从库里算，页面只照着显示。

const opening = (text: string): SessionEventBody[] => [
	{
		type: "user_message",
		message_id: randomUUID(),
		text,
		steer: false,
		author: "tester",
		author_user_id: null,
	},
	{ type: "turn_started", turn: 1 },
	{
		type: "turn_end",
		turn: 1,
		outcome: "completed",
		reason: "助手已完成",
		steps: 1,
		model_calls: 1,
		duration_ms: 1000,
	},
];

async function scenario(controlPlane: TestControlPlane, name: string): Promise<string> {
	const res = await controlPlane.fetch("/projects/default/orchestrations", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name }),
	});
	expect(res.status).toBe(201);
	return ((await res.json()) as { id: string }).id;
}

/** 发起人是登录的测试用户的一个空闲会话，勾选了 `scenarioId`；`minutesAgo` 决定最近活动的先后。 */
async function sessionGranting(
	controlPlane: TestControlPlane,
	title: string,
	scenarioId: string,
	minutesAgo: number,
): Promise<string> {
	const { id: me } = await controlPlane.users.user();
	const at = new Date(Date.now() - minutesAgo * 60_000);
	const id = await seedSession(controlPlane.database.url, {
		title,
		status: "idle",
		createdBy: "tester",
		createdByUserId: me,
		events: opening(title),
		at,
	});
	const res = await controlPlane.fetch(`/sessions/${id}/grants`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ scenarios: [scenarioId], agents: [], feishu_bots: [] }),
	});
	expect(res.status, await res.clone().text()).toBe(200);
	return id;
}

/** 结束会话：直接写库（结束会话的接口要先叫助手服务收尾，e2e 里没有助手服务）；名单只看会话的状态。 */
const end = (controlPlane: TestControlPlane, id: string) =>
	endSessionInDb(controlPlane.database.url, id);

const banner = (page: import("@playwright/test").Page) => page.getByTestId("editing-sessions");

test("会话勾选了场景：画布顶部写明哪些会话可以改它（最近活动在前），点标题进那个会话；会话结束之后不再显示", async ({
	page,
	controlPlane,
}) => {
	const id = await scenario(controlPlane, "巡检");
	const older = await sessionGranting(controlPlane, "给巡检加一个超时参数", id, 30);
	const newer = await sessionGranting(controlPlane, "把巡检的告警阈值调低", id, 5);
	await page.goto(`/orchestrations/${id}`);
	await expect(banner(page)).toHaveText(
		"会话「把巡检的告警阈值调低」、「给巡检加一个超时参数」可以改这个场景，它保存的新版本会出现在版本历史里",
	);
	// 链接带场景所在的项目（#499）。
	const link = banner(page).getByRole("link", { name: "给巡检加一个超时参数" });
	await expect(link).toHaveAttribute("href", `/p/default/sessions/${older}`);
	await link.click();
	await expect(page).toHaveURL(new RegExp(`/p/default/sessions/${older}$`));

	// 结束较新的那个：再打开场景，只剩另一个；两个都结束了，整行不显示。
	await end(controlPlane, newer);
	await page.goto(`/orchestrations/${id}`);
	await expect(banner(page)).toHaveText(
		"会话「给巡检加一个超时参数」可以改这个场景，它保存的新版本会出现在版本历史里",
	);
	await end(controlPlane, older);
	await page.goto(`/orchestrations/${id}`);
	await expect(page.getByRole("heading", { name: "巡检" })).toBeVisible();
	await expect(banner(page)).toHaveCount(0);
});

test("没有会话能改它：不显示", async ({ page, controlPlane }) => {
	const id = await scenario(controlPlane, "巡检");
	await page.goto(`/orchestrations/${id}`);
	await expect(page.getByRole("heading", { name: "巡检" })).toBeVisible();
	await expect(banner(page)).toHaveCount(0);
});
