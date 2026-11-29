import type { Page } from "@playwright/test";
import { orchestrationsApi } from "@sfly/schema";
import { actAs } from "../../server/test/support/credentials.js";
import { storedDocument } from "../../server/test/support/stored-document";
import type { TestControlPlane } from "../../server/test/support/test-control-plane";
import { inspector, nodeCard, openEditor } from "./editor-support";
import { expect, test } from "./fixtures";
import { setProjectSecret } from "./run-presets-support";
import { createScenario, publishPackage, triggerRun } from "./support";

// 场景版本里 secret 参数的默认值（#503）：版本里只有它引用的项目密钥名（`secret_ref`），没有原值；
// 画布里 secret 参数没有默认值输入框，改填密钥名；运行时节点收到密钥当时的值。

const SECRET = "test-secret-value";
const REF = "api-token";

/** 入口参数 api_token（secret，默认值引用项目密钥 api-token）和 region；api_token 传给节点的 host 输入，Agent 收到的就是它的值。 */
const SCENARIO = {
	default_agent: "agent-a",
	nodes: [
		{
			id: "entry",
			kind: "entry",
			position: { x: 0, y: 0 },
			params: [
				{ name: "api_token", type: "string", secret: true, secret_ref: REF },
				{ name: "region", type: "string", default: "cn-east" },
			],
		},
		{
			id: "ping",
			kind: "package",
			package: "demo-checks",
			node: "ping",
			position: { x: 300, y: 0 },
			inputs: { host: "${{ params.api_token }}" },
		},
	],
	edges: [{ from: "entry", to: "ping", kind: "chain" }],
	packages: { "demo-checks": "1.2.0" },
};

const tokenParam = (page: Page) => inspector(page).getByRole("group", { name: "参数 api_token" });
const regionParam = (page: Page) => inspector(page).getByRole("group", { name: "参数 region" });
const refInput = (page: Page) => tokenParam(page).getByLabel("默认值引用的项目密钥");

async function openScenario(
	page: Page,
	controlPlane: TestControlPlane,
	document: Record<string, unknown> = SCENARIO,
): Promise<string> {
	await publishPackage(controlPlane);
	await setProjectSecret(controlPlane, REF, SECRET);
	const id = await createScenario(controlPlane, "secret 默认值", document);
	await openEditor(page, id, "ping");
	await nodeCard(page, "entry").click();
	return id;
}

const head = async (controlPlane: TestControlPlane, id: string) =>
	orchestrationsApi.head.response.parse(
		await (await controlPlane.fetch(`/orchestrations/${id}/head`)).json(),
	);

/** 入口节点各参数的 [名称, default, secret_ref]。 */
const declsOf = async (controlPlane: TestControlPlane, id: string, number?: number) => {
	const entry = (await storedDocument(controlPlane, id, number)).nodes.find(
		(n) => n.id === "entry",
	);
	return entry?.kind === "entry" ? entry.params.map((p) => [p.name, p.default, p.secret_ref]) : [];
};

test("打开画布：secret 参数没有默认值输入框，填的是引用的密钥名，页面里没有密钥的值；改别的字段、保存，引用不变，运行收到密钥的值", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent-a" });
	const id = await openScenario(page, controlPlane);
	await expect(refInput(page)).toHaveValue(REF);
	await expect(tokenParam(page).getByLabel("默认值", { exact: true })).toHaveCount(0);
	await expect(tokenParam(page).getByRole("button", { name: "临时显示默认值" })).toHaveCount(0);
	await expect(page.locator("body")).not.toContainText(SECRET);
	expect(await page.content()).not.toContain(SECRET);

	// 改别的字段（普通参数的默认值）再保存：项目里有这个密钥，没有警告。
	await regionParam(page).getByRole("combobox", { name: "默认值" }).fill("cn-west");
	await page.keyboard.press("Control+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	await expect(page.getByText("条警告")).toHaveCount(0);

	// 版本里只有密钥名，任何响应里都没有密钥的值。
	const saved = await head(controlPlane, id);
	expect(JSON.stringify(saved)).not.toContain(SECRET);
	expect(await declsOf(controlPlane, id)).toEqual([
		["api_token", undefined, REF],
		["region", "cn-west", undefined],
	]);
	await expect(refInput(page)).toHaveValue(REF);

	// 运行：节点收到的是密钥当时的值。
	await setProjectSecret(controlPlane, REF, "test-secret-rotated");
	await triggerRun(controlPlane, id);
	expect((await agent.nextAssign()).inputs).toMatchObject({ host: "test-secret-rotated" });
});

test("改填别的密钥名：新引用保存下来，运行收到那个密钥的值；清空密钥名就是没有默认值", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent-a" });
	await setProjectSecret(controlPlane, "other-token", "test-secret-other");
	const id = await openScenario(page, controlPlane);

	await refInput(page).fill("other-token");
	await page.keyboard.press("Control+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	expect(await declsOf(controlPlane, id)).toEqual([
		["api_token", undefined, "other-token"],
		["region", "cn-east", undefined],
	]);
	await triggerRun(controlPlane, id);
	expect((await agent.nextAssign()).inputs).toMatchObject({ host: "test-secret-other" });

	await refInput(page).fill("");
	await page.keyboard.press("Control+s");
	await expect(page.getByText("已保存为版本 3")).toBeVisible();
	expect(await declsOf(controlPlane, id)).toEqual([
		["api_token", undefined, undefined],
		["region", "cn-east", undefined],
	]);
});

test("引用的密钥项目里没有：保存成功，提示警告「触发运行前需要处理」", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await connectAgent({ name: "agent-a" });
	const id = await openScenario(page, controlPlane);
	await refInput(page).fill("not-set-yet");
	await page.keyboard.press("Control+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	await expect(page.getByText("1 条警告，触发运行前需要处理")).toBeVisible();
	expect(await declsOf(controlPlane, id)).toEqual([
		["api_token", undefined, "not-set-yet"],
		["region", "cn-east", undefined],
	]);
});

test("密钥名不合规则：保存被拒绝，提示里写明原因，什么都不保存", async ({ page, controlPlane }) => {
	const id = await openScenario(page, controlPlane);
	await refInput(page).fill("bad name!");
	await page.keyboard.press("Control+s");
	await expect(page.getByText("保存失败")).toBeVisible();
	await expect(page.getByText("引用的密钥名不合规则")).toBeVisible();
	await expect(page.getByText("已保存为版本 2")).toHaveCount(0);
	expect((await head(controlPlane, id)).number).toBe(1);
});

test("普通参数改成 secret：确认框写明默认值会去掉，确认后默认值没了，改填密钥名", async ({
	page,
	controlPlane,
}) => {
	const id = await openScenario(page, controlPlane);
	await regionParam(page).getByRole("switch", { name: "secret" }).click();
	const confirm = page.getByRole("dialog", { name: "把参数 region 设为「secret」？" });
	await expect(confirm).toContainText("它现在的默认值会去掉");
	await expect(confirm).toContainText("先在项目密钥里设好，再在这里填密钥名");
	// 先点「保持普通参数」：什么都不变。
	await confirm.getByRole("button", { name: "保持普通参数" }).click();
	await expect(regionParam(page).getByLabel("默认值引用的项目密钥")).toHaveCount(0);

	await regionParam(page).getByRole("switch", { name: "secret" }).click();
	await confirm.getByRole("button", { name: "设为 secret" }).click();
	const region = regionParam(page).getByLabel("默认值引用的项目密钥");
	await expect(region).toHaveValue("");
	await region.fill(REF);
	await page.keyboard.press("Control+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	expect(await declsOf(controlPlane, id)).toEqual([
		["api_token", undefined, REF],
		["region", undefined, REF],
	]);
});

test("没有默认值的普通参数改成 secret：不用确认", async ({ page, controlPlane }) => {
	await openScenario(page, controlPlane, {
		...SCENARIO,
		nodes: [
			{
				...SCENARIO.nodes[0],
				params: [
					{ name: "api_token", type: "string", secret: true, secret_ref: REF },
					{ name: "region", type: "string" },
				],
			},
			SCENARIO.nodes[1],
		],
	});
	await regionParam(page).getByRole("switch", { name: "secret" }).click();
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(regionParam(page).getByLabel("默认值引用的项目密钥")).toHaveValue("");
});

test("取消「secret」：确认框写明引用会去掉，保存后 secret_ref 没了，不会带到普通参数上", async ({
	page,
	controlPlane,
}) => {
	const id = await openScenario(page, controlPlane);
	await tokenParam(page).getByRole("switch", { name: "secret" }).click();
	const confirm = page.getByRole("dialog", { name: "取消参数 api_token 的「secret」标记？" });
	await expect(confirm).toContainText(`默认值引用的密钥 ${REF} 会去掉`);
	await confirm.getByRole("button", { name: "取消 secret 标记" }).click();
	// 不再是 secret：普通的输入框，默认值是空的（显示的是占位提示）。
	await expect(tokenParam(page).getByRole("combobox", { name: "默认值" })).toHaveText(
		"默认值（可选）",
	);
	await page.keyboard.press("Control+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	expect(await declsOf(controlPlane, id)).toEqual([
		["api_token", undefined, undefined],
		["region", "cn-east", undefined],
	]);
	expect(JSON.stringify(await storedDocument(controlPlane, id))).not.toContain(SECRET);
});

test("保存冲突后「另存为新场景」：引用照样带过去，新场景里还是引用这个密钥", async ({
	page,
	controlPlane,
}) => {
	const id = await openScenario(page, controlPlane);
	// 本地改一点，别人先保存了新版本。
	await regionParam(page).getByRole("combobox", { name: "默认值" }).fill("cn-west");
	await controlPlane.fetch(`/orchestrations/${id}/versions`, {
		method: "POST",
		headers: { "content-type": "application/json", ...actAs("bob") },
		body: JSON.stringify({ base_version: 1, document: { ...SCENARIO, default_agent: "agent-b" } }),
	});
	await page.keyboard.press("Control+s");
	const dialog = page.getByRole("dialog", { name: "保存被拦截：场景已有更新的版本" });
	await expect(dialog).toBeVisible();
	await expect(dialog).not.toContainText("secret 默认值");
	await dialog.getByRole("button", { name: "另存为新场景" }).click();
	await expect(page).not.toHaveURL(new RegExp(id));
	const copyId = page.url().split("/").at(-1) as string;
	expect(copyId).toMatch(/^[0-9a-f-]{36}$/);
	expect(await declsOf(controlPlane, copyId)).toEqual([
		["api_token", undefined, REF],
		["region", "cn-west", undefined],
	]);
});
