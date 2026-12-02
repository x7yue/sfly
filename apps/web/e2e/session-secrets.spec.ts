import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import type { SessionEventBody } from "@sfly/schema";
import { seedSession } from "../../server/test/support/sessions.js";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import { signInAs } from "./agent-admin-support";
import { fulfillJson, openPermissions, READY, stubSessionList } from "./assistant-support";
import { expect, test } from "./fixtures";

// 会话的「联调时可以使用项目密钥」（#497 第 3 个 PR）：会话页的开关（只有有编辑权限的人能改；会话令牌改不了由控制面的测试守着）、
// 成果栏和时间线上运行的「没有解析 secret 参数」标记和放行办法、助手页新建会话时的勾选。说法和控制面的报错一致：
// 没勾选时会话触发的运行「不解析 secret 参数」，放行办法是触发时给值或者勾选它。

const TITLE = "给 http_check 加一个超时参数";
const LABEL = "联调时可以使用项目密钥";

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

/** 控制面上这个会话现在的 `use_project_secrets`（会话视图）。 */
async function storedSecrets(controlPlane: TestControlPlane, id: string): Promise<boolean> {
	const view = (await (await controlPlane.fetch(`/sessions/${id}`)).json()) as {
		use_project_secrets: boolean;
	};
	return view.use_project_secrets;
}

const secretsSwitch = (page: Page) => page.getByRole("switch", { name: LABEL });
const help = (page: Page) => page.getByTestId("session-secrets-help");
const results = (page: Page) => page.getByTestId("session-results");
const timeline = (page: Page) => page.getByRole("list", { name: "会话的时间线" });

test("会话页的开关：没勾选时写明助手触发的运行不解析 secret 参数；勾选后说明跟着变、刷新之后还在", async ({
	page,
	controlPlane,
}) => {
	const id = await seedSession(controlPlane.database.url, {
		title: TITLE,
		status: "idle",
		events: [...opening, closing],
	});
	await page.goto(`/sessions/${id}`);
	await openPermissions(page);
	await expect(secretsSwitch(page)).not.toBeChecked();
	await expect(secretsSwitch(page)).toHaveAccessibleDescription(
		"助手触发的运行不解析 secret 参数（场景里的默认值、运行预设里的值都不用，必填的要在触发时给值），带 secret 值的任务也不派到工作台。只影响之后触发的运行，助手改不了。",
	);

	await secretsSwitch(page).click();
	await expect(secretsSwitch(page)).toBeChecked();
	await expect(help(page)).toContainText("助手触发的运行照常使用场景里的默认值");
	await expect.poll(() => storedSecrets(controlPlane, id)).toBe(true);
	await page.reload();
	await openPermissions(page);
	await expect(secretsSwitch(page)).toBeChecked();

	// 再关上：回到不解析的说法。
	await secretsSwitch(page).click();
	await expect(secretsSwitch(page)).not.toBeChecked();
	await expect(help(page)).toContainText("不解析 secret 参数");
	await expect.poll(() => storedSecrets(controlPlane, id)).toBe(false);
});

test("没有编辑权限的人点开关：控制面拒绝，写明没有改成和原因，开关回到原来的样子", async ({
	page,
	controlPlane,
}) => {
	const id = await seedSession(controlPlane.database.url, {
		title: TITLE,
		status: "idle",
		events: [...opening, closing],
	});
	await signInAs(page.context(), controlPlane, { login: "reader", role: "read_only" });
	await page.goto(`/sessions/${id}`);
	await openPermissions(page);
	await secretsSwitch(page).click();
	await expect(page.getByRole("alert").filter({ hasText: "没有改成：" })).toBeVisible();
	await expect(secretsSwitch(page)).not.toBeChecked();
	expect(await storedSecrets(controlPlane, id)).toBe(false);
});

test("会话已结束：不再有开关，只写一句结束时勾没勾选", async ({ page, controlPlane }) => {
	const id = await seedSession(controlPlane.database.url, {
		title: TITLE,
		status: "ended",
		events: [...opening, closing],
	});
	await page.goto(`/sessions/${id}`);
	await expect(page.getByTestId("session-secrets")).toHaveText(
		"联调时可以使用项目密钥：没勾选（会话已结束）",
	);
	await expect(secretsSwitch(page)).toHaveCount(0);
});

test("运行的标记：触发时没勾选的运行在时间线和成果栏里都标「没有解析 secret 参数」，成果栏写明怎么放行；勾选之后那一句跟着变", async ({
	page,
	controlPlane,
}) => {
	const withheld = randomUUID();
	const resolved = randomUUID();
	const id = await seedSession(controlPlane.database.url, {
		title: TITLE,
		status: "idle",
		events: [
			...opening,
			{
				type: "platform",
				kind: "run",
				turn: 1,
				run_id: withheld,
				scenario_name: "巡检",
				secrets_withheld: true,
			},
			{
				type: "platform",
				kind: "run",
				turn: 1,
				run_id: resolved,
				scenario_name: "巡检",
				secrets_withheld: false,
			},
			closing,
		],
	});
	await page.goto(`/sessions/${id}`);
	await openPermissions(page);
	for (const where of [timeline(page), results(page)]) {
		const marked = where.locator(`[data-testid="run-card"][data-run="${withheld}"]`);
		await expect(marked.getByTestId("run-card-withheld")).toHaveText("没有解析 secret 参数");
		await expect(marked.getByTestId("run-card-withheld")).toHaveAttribute(
			"title",
			"触发时会话没勾选「联调时可以使用项目密钥」：场景里的默认值、运行预设里的 secret 值都没用，只用了触发时给的值",
		);
		const plain = where.locator(`[data-testid="run-card"][data-run="${resolved}"]`);
		await expect(plain).toBeVisible();
		await expect(plain.getByTestId("run-card-withheld")).toHaveCount(0);
	}
	const note = results(page).getByTestId("results-withheld-note");
	await expect(note).toHaveText(
		"标着「没有解析 secret 参数」的运行没用场景里的默认值和运行预设里的 secret 值。要用，在下面「这个会话的权限」里勾选「联调时可以使用项目密钥」，再让助手重新触发；或者让助手在触发时给值。",
	);
	await secretsSwitch(page).click();
	await expect(note).toHaveText(
		"标着「没有解析 secret 参数」的运行是勾选之前触发的。现在已经勾选，让助手重新触发就会使用场景里的默认值和运行预设里的 secret 值。",
	);
	// 已经存在的运行标记不变：它记的是触发那一刻的决定。
	await expect(
		results(page).locator(`[data-run="${withheld}"]`).getByTestId("run-card-withheld"),
	).toBeVisible();
});

test("会话结束之后：放行的那一句不再让人去勾选、也不提已经不在的「这个会话的权限」，写明要新建会话（#1113）", async ({
	page,
	controlPlane,
}) => {
	const withheld = randomUUID();
	const id = await seedSession(controlPlane.database.url, {
		title: TITLE,
		status: "ended",
		events: [
			...opening,
			{
				type: "platform",
				kind: "run",
				turn: 1,
				run_id: withheld,
				scenario_name: "巡检",
				secrets_withheld: true,
			},
			closing,
			{ type: "session_ended", by: "tester" },
		],
	});
	await page.goto(`/sessions/${id}`);
	await expect(
		results(page).locator(`[data-run="${withheld}"]`).getByTestId("run-card-withheld"),
	).toHaveText("没有解析 secret 参数");
	const note = results(page).getByTestId("results-withheld-note");
	await expect(note).toHaveText(
		"标着「没有解析 secret 参数」的运行没用场景里的默认值和运行预设里的 secret 值。会话已结束，不能再勾选或重新触发；要用，新建一个会话并勾选「联调时可以使用项目密钥」。",
	);
	await expect(note).not.toContainText("这个会话的权限");
	// 结束之后没有开关，只写结束时是什么。
	await expect(secretsSwitch(page)).toHaveCount(0);
	await expect(page.getByText("联调时可以使用项目密钥：没勾选（会话已结束）")).toBeVisible();
});

test("没有运行标着没有解析时，成果栏不写放行的那一句", async ({ page, controlPlane }) => {
	const id = await seedSession(controlPlane.database.url, {
		title: TITLE,
		status: "idle",
		events: [
			...opening,
			{ type: "platform", kind: "run", turn: 1, run_id: randomUUID(), scenario_name: "巡检" },
			closing,
		],
	});
	await page.goto(`/sessions/${id}`);
	await openPermissions(page);
	await expect(results(page).getByTestId("run-card")).toBeVisible();
	await expect(results(page).getByTestId("results-withheld-note")).toHaveCount(0);
});

test("新建会话时可以勾选：请求里带着 use_project_secrets，勾上之后说明跟着变", async ({
	page,
	controlPlane,
}) => {
	const id = await seedSession(controlPlane.database.url, {
		title: TITLE,
		status: "running",
		events: opening.slice(0, 1),
	});
	let posted: unknown;
	await stubSessionList(page, READY, [], async (route, body) => {
		posted = body;
		const detail = (await (await controlPlane.fetch(`/sessions/${id}`)).json()) as Record<
			string,
			unknown
		>;
		const { events: _events, has_more: _hasMore, ...view } = detail;
		await fulfillJson(route, 201, view);
	});
	await page.goto("/sessions");
	await openPermissions(page);
	const box = page.getByRole("checkbox", { name: LABEL });
	await expect(box).not.toBeChecked();
	await expect(box).toHaveAccessibleDescription(
		"不勾选时，助手触发的运行不解析 secret 参数（场景里的默认值、运行预设里的 secret 值都不用）；之后可以在会话页改。",
	);
	await box.check();
	await expect(box).toHaveAccessibleDescription(
		"助手触发的运行照常使用场景里的默认值和运行预设里的 secret 值，带 secret 值的任务也可以派到工作台。",
	);
	await page.getByRole("textbox", { name: "要做什么？" }).fill(TITLE);
	await page.getByRole("button", { name: "开始" }).click();
	await expect(page).toHaveURL(new RegExp(`/sessions/${id}$`));
	expect(posted).toEqual({ text: TITLE, use_project_secrets: true });
});
