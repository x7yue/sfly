import type { Page } from "@playwright/test";
import { signInAs } from "./agent-admin-support";
import { expect, test } from "./fixtures";
import {
	createRunPreset,
	listRunPresets,
	saveScenarioVersion,
	setProjectSecret,
} from "./run-presets-support";
import { createScenario, publishPackage } from "./support";

// secret 参数在预设里引用项目密钥（#503，ADR 0034）：新建、编辑时沿用和换成别的密钥、普通参数也能引用，再用预设触发。

/** 入口参数 host 与 secret 的 api_token；api_token 会传给节点的 url 输入，Agent 收到的就是原值。 */
const SCENARIO = {
	default_agent: "agent-a",
	nodes: [
		{
			id: "entry",
			kind: "entry",
			params: [
				{ name: "host", type: "string", required: true },
				{ name: "api_token", type: "string", required: true, secret: true },
			],
		},
		{
			id: "check",
			kind: "package",
			package: "demo-checks",
			node: "http_check",
			inputs: { url: "${{ params.api_token }}" },
		},
	],
	edges: [{ from: "entry", to: "check", kind: "chain" }],
	packages: { "demo-checks": "1.2.0" },
};

const TOKEN = "fake-live-s3cr3t-1a2b3c";
const OTHER_TOKEN = "fake-other-s3cr3t-4d5e6f";

async function openPresets(page: Page) {
	await page
		.getByRole("article", { name: "巡检" })
		.getByRole("button", { name: "更多操作" })
		.click();
	await page.getByRole("menuitem", { name: "运行预设…" }).click();
	return page.getByRole("dialog", { name: "运行预设" });
}

/** 打开运行抽屉，选中预设；预设参数都锁定，直接触发。 */
async function triggerWith(page: Page, preset: string) {
	await page
		.getByRole("article", { name: "巡检" })
		.getByRole("button", { name: "运行", exact: true })
		.click();
	const drawer = page.getByRole("dialog", { name: "运行 · 巡检" });
	await drawer.getByRole("combobox", { name: "运行预设" }).selectOption({ label: preset });
	return drawer;
}

test("新建预设时 secret 参数填项目密钥的名字，编辑时沿用，再用它触发：界面上只有密钥名，运行用的是密钥当时的值", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent-a" });
	await publishPackage(controlPlane);
	await setProjectSecret(controlPlane, "prod-token", TOKEN);
	const id = await createScenario(controlPlane, "巡检", SCENARIO);
	await page.goto("/orchestrations");

	const dialog = await openPresets(page);
	await dialog.getByRole("button", { name: "新建预设" }).click();
	const form = page.getByRole("dialog", { name: "新建运行预设" });
	await form.getByLabel("名称").fill("生产环境");

	// secret 参数勾选后填的是密钥名（普通文本框，不是密码框），也没有「引用项目密钥」开关；必须填。
	const checkbox = form.getByRole("checkbox", { name: "预设 api_token" });
	await expect(checkbox).toBeEnabled();
	await checkbox.check();
	const token = form.getByRole("combobox", { name: /^api_token / });
	await expect(token).not.toHaveAttribute("type", "password");
	await expect(token).toHaveValue("");
	await expect(form.getByRole("checkbox", { name: "引用项目密钥 api_token" })).toHaveCount(0);
	await form.getByRole("checkbox", { name: "预设 host" }).check();
	await form.getByRole("textbox", { name: /^host / }).fill("10.0.0.8");
	await form.getByRole("button", { name: "保存" }).click();
	await expect(token).toHaveAttribute("aria-invalid", "true");
	// 项目里没有的密钥：控制面拒绝，原因写在这一行。
	await token.fill("no-such-secret");
	await form.getByRole("button", { name: "保存" }).click();
	await expect(form.getByText("这个项目里没有密钥 no-such-secret")).toBeVisible();
	await expect(token).toHaveAttribute("aria-invalid", "true");
	await token.fill("prod-token");
	await expect(form.getByText("这个项目里没有密钥 no-such-secret")).toHaveCount(0);
	await form.getByRole("button", { name: "保存" }).click();
	await expect(form).toBeHidden();

	// 列表里引用写成「密钥 名字」，不是 ******；接口返回的是引用，没有值。
	const list = dialog.getByRole("list", { name: "运行预设" });
	await expect(list).toContainText("host = 10.0.0.8");
	await expect(list).toContainText("api_token = 密钥 prod-token");
	await expect(list).not.toContainText("******");
	await expect(list).not.toContainText(TOKEN);
	const [saved] = await listRunPresets(controlPlane, id);
	expect(saved?.params).toEqual([
		{ name: "host", secret: false, value: "10.0.0.8" },
		{ name: "api_token", secret: true, secret_ref: "prod-token" },
	]);

	// 编辑：这一行显示引用的密钥名，原值不在页面上；不改它就保存，沿用这个引用。
	await dialog.getByRole("button", { name: "编辑 生产环境" }).click();
	const edit = page.getByRole("dialog", { name: "编辑运行预设" });
	await expect(edit.getByRole("checkbox", { name: "预设 api_token" })).toBeChecked();
	await expect(edit.getByRole("combobox", { name: /^api_token / })).toHaveValue("prod-token");
	await expect(edit).not.toContainText(TOKEN);
	await edit.getByRole("textbox", { name: /^host / }).fill("10.0.0.9");
	await edit.getByRole("button", { name: "保存" }).click();
	await expect(edit).toBeHidden();
	await expect(list).toContainText("host = 10.0.0.9");
	await expect(list).toContainText("api_token = 密钥 prod-token");
	await dialog.getByRole("button", { name: "关闭" }).click();

	// 运行抽屉：引用密钥的参数留空沿用预设密钥（不暴露原值）；不修改直接触发，运行用的是密钥当时的值，运行上的参数是打码的。
	const drawer = await triggerWith(page, "生产环境");
	const secretInput = drawer.getByRole("textbox", { name: /^api_token / });
	await expect(secretInput).toHaveValue("");
	await expect(secretInput).toHaveAttribute("placeholder", "留空沿用预设密钥 prod-token");
	await expect(secretInput).not.toHaveAttribute("readonly", "");
	await expect(drawer).not.toContainText(TOKEN);
	await drawer.getByRole("button", { name: "触发运行" }).click();

	expect((await agent.nextAssign()).inputs).toEqual({ url: TOKEN });
	await expect(drawer.getByTestId("summary-status")).toHaveText("运行中");
	const runs = (await (await controlPlane.fetch(`/orchestrations/${id}/runs`)).json()) as {
		runs: Array<{ id: string }>;
	};
	const run = await (await controlPlane.fetch(`/runs/${runs.runs[0]?.id}`)).json();
	expect(run.params).toEqual({ host: "10.0.0.9", api_token: "******" });
	expect(run.preset).toMatchObject({
		name: "生产环境",
		params: ["host", "api_token"],
		overridden_params: [],
	});
});

test("运行抽屉里可直接临时覆盖 secret 预设参数（填临时值或改用其他项目密钥），仅本次生效且不改预设", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent-a", slots: 4 });
	await publishPackage(controlPlane);
	await setProjectSecret(controlPlane, "prod-token", TOKEN);
	await setProjectSecret(controlPlane, "other-token", OTHER_TOKEN);
	const id = await createScenario(controlPlane, "巡检", SCENARIO);
	await createRunPreset(controlPlane, id, {
		name: "生产环境",
		params: [
			{ name: "host", value: "10.0.0.8" },
			{ name: "api_token", secret_ref: "prod-token" },
		],
	});
	await page.goto("/orchestrations");

	// 1. 填临时值覆盖 secret 预设参数，点「恢复预设值」后恢复沿用，再填临时值触发。
	let drawer = await triggerWith(page, "生产环境");
	const secretInput = drawer.getByRole("textbox", { name: /^api_token / });
	await secretInput.fill("fake-temp-secret-override");
	await expect(drawer.getByText("已临时修改", { exact: true })).toBeVisible();
	await drawer.getByRole("button", { name: /恢复预设值.*api_token/ }).click();
	await expect(secretInput).toHaveValue("");
	await expect(drawer.getByText("已临时修改", { exact: true })).toHaveCount(0);

	await secretInput.fill("fake-temp-secret-override");
	await drawer.getByRole("button", { name: "触发运行" }).click();
	expect((await agent.nextAssign()).inputs).toEqual({ url: "fake-temp-secret-override" });
	await expect(drawer.getByTestId("summary-status")).toHaveText("运行中");
	await page.keyboard.press("Escape");
	await expect(drawer).toBeHidden();

	// 推进手动时钟，保证第二次运行的 started_at 严格晚于第一次（列表排序稳定）。
	await clock.advance(1_000);

	// 2. 勾选「改用其他项目密钥」临时换用 other-token。
	drawer = await triggerWith(page, "生产环境");
	await drawer.getByRole("checkbox", { name: "改用其他项目密钥 api_token" }).check();
	const refInput = drawer.getByRole("combobox", { name: /^api_token / });
	await refInput.fill("other-token");
	await expect(drawer.getByText("已临时修改", { exact: true })).toBeVisible();
	await drawer.getByRole("button", { name: "触发运行" }).click();
	expect((await agent.nextAssign()).inputs).toEqual({ url: OTHER_TOKEN });
	await expect(drawer.getByTestId("summary-status")).toHaveText("运行中");

	// 两次运行分别记录 overridden_params，且预设本身依然引用 prod-token。
	const runs = (await (await controlPlane.fetch(`/orchestrations/${id}/runs`)).json()) as {
		runs: Array<{ id: string }>;
	};
	expect(runs.runs).toHaveLength(2);
	const latest = await (await controlPlane.fetch(`/runs/${runs.runs[0]?.id}`)).json();
	expect(latest.secret_refs).toEqual({ api_token: "other-token" });
	expect(latest.preset).toMatchObject({
		name: "生产环境",
		params: ["host", "api_token"],
		overridden_params: ["api_token"],
	});
	const first = await (await controlPlane.fetch(`/runs/${runs.runs[1]?.id}`)).json();
	expect(first.secret_refs).toEqual({});
	expect(first.preset).toMatchObject({
		name: "生产环境",
		params: ["host", "api_token"],
		overridden_params: ["api_token"],
	});
	expect((await listRunPresets(controlPlane, id))[0]?.params).toEqual([
		{ name: "host", secret: false, value: "10.0.0.8" },
		{ name: "api_token", secret: true, secret_ref: "prod-token" },
	]);
});

test("编辑时把引用改成别的密钥：运行用新密钥的值；取消勾选后它不再是预设参数", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent-a" });
	await publishPackage(controlPlane);
	await setProjectSecret(controlPlane, "prod-token", TOKEN);
	await setProjectSecret(controlPlane, "other-token", OTHER_TOKEN);
	const id = await createScenario(controlPlane, "巡检", SCENARIO);
	await createRunPreset(controlPlane, id, {
		name: "生产环境",
		params: [
			{ name: "host", value: "10.0.0.8" },
			{ name: "api_token", secret_ref: "prod-token" },
		],
	});
	await page.goto("/orchestrations");

	const dialog = await openPresets(page);
	await dialog.getByRole("button", { name: "编辑 生产环境" }).click();
	const edit = page.getByRole("dialog", { name: "编辑运行预设" });
	// 有「管理」范围：密钥名有项目里已有密钥的候选。
	const token = edit.getByRole("combobox", { name: /^api_token / });
	await expect(token).toHaveValue("prod-token");
	await expect(edit.locator("datalist option")).toHaveCount(2);
	await token.fill("other-token");
	await edit.getByRole("button", { name: "保存" }).click();
	await expect(edit).toBeHidden();
	await expect(dialog.getByRole("list", { name: "运行预设" })).toContainText(
		"api_token = 密钥 other-token",
	);
	await dialog.getByRole("button", { name: "关闭" }).click();

	const drawer = await triggerWith(page, "生产环境");
	await drawer.getByRole("button", { name: "触发运行" }).click();
	expect((await agent.nextAssign()).inputs).toEqual({ url: OTHER_TOKEN });

	// 取消勾选 secret 参数：不再是预设参数，不再带着引用。
	await page.goto("/orchestrations");
	const again = await openPresets(page);
	await again.getByRole("button", { name: "编辑 生产环境" }).click();
	const form = page.getByRole("dialog", { name: "编辑运行预设" });
	await form.getByRole("checkbox", { name: "预设 api_token" }).uncheck();
	await form.getByRole("button", { name: "保存" }).click();
	await expect(form).toBeHidden();
	expect((await listRunPresets(controlPlane, id))[0]?.params.map((p) => p.name)).toEqual(["host"]);
});

test("普通参数打开「引用项目密钥」：这一行改填密钥名，保存后打码、触发时锁定；关掉回到固定一个值", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane);
	await setProjectSecret(controlPlane, "host-secret", "fake-host-value");
	const id = await createScenario(controlPlane, "巡检", SCENARIO);
	await page.goto("/orchestrations");

	const dialog = await openPresets(page);
	await dialog.getByRole("button", { name: "新建预设" }).click();
	const form = page.getByRole("dialog", { name: "新建运行预设" });
	await form.getByLabel("名称").fill("引用主机");
	await form.getByRole("checkbox", { name: "预设 host" }).check();
	const host = form.getByRole("combobox", { name: /^host / });
	await form.getByRole("checkbox", { name: "引用项目密钥 host" }).check();
	await expect(host).toHaveValue("");
	await host.fill("host-secret");
	await form.getByRole("checkbox", { name: "预设 api_token" }).check();
	await form.getByRole("combobox", { name: /^api_token / }).fill("host-secret");
	await form.getByRole("button", { name: "保存" }).click();
	await expect(form).toBeHidden();

	expect((await listRunPresets(controlPlane, id))[0]?.params).toEqual([
		{ name: "host", secret: true, secret_ref: "host-secret" },
		{ name: "api_token", secret: true, secret_ref: "host-secret" },
	]);
	await expect(dialog.getByRole("list", { name: "运行预设" })).toContainText(
		"host = 密钥 host-secret",
	);

	// 编辑：开关是打开的；关掉以后回到固定一个值（空，要填）。
	await dialog.getByRole("button", { name: "编辑 引用主机" }).click();
	const edit = page.getByRole("dialog", { name: "编辑运行预设" });
	const toggle = edit.getByRole("checkbox", { name: "引用项目密钥 host" });
	await expect(toggle).toBeChecked();
	await toggle.uncheck();
	await expect(edit.getByRole("textbox", { name: /^host / })).toHaveValue("");
	await edit.getByRole("textbox", { name: /^host / }).fill("10.0.0.8");
	await edit.getByRole("button", { name: "保存" }).click();
	await expect(edit).toBeHidden();
	expect((await listRunPresets(controlPlane, id))[0]?.params[0]).toEqual({
		name: "host",
		secret: false,
		value: "10.0.0.8",
	});
});

test("参数保存之后才声明为 secret，预设里存的是普通值：预设失效，这一行要求改填密钥名并写明原因，改好后恢复可用", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane);
	await setProjectSecret(controlPlane, "prod-token", TOKEN);
	const plain = {
		...SCENARIO,
		nodes: SCENARIO.nodes.map((n) =>
			n.kind === "entry"
				? {
						...n,
						params: [
							{ name: "host", type: "string", required: true },
							{ name: "api_token", type: "string", required: true },
						],
					}
				: n,
		),
	};
	const id = await createScenario(controlPlane, "巡检", plain);
	await createRunPreset(controlPlane, id, {
		name: "旧预设",
		params: [{ name: "api_token", value: "fake-plain-value-9z8y7x" }],
	});
	await saveScenarioVersion(controlPlane, id, SCENARIO);
	await page.goto("/orchestrations");

	const dialog = await openPresets(page);
	const row = dialog.getByRole("listitem").filter({ hasText: "旧预设" });
	await expect(row).toContainText("已失效");
	await expect(row).toContainText("参数 api_token 现在是 secret 参数，预设里存的是普通的值");
	await expect(row).toContainText("api_token = ******");
	await expect(row).not.toContainText("fake-plain-value-9z8y7x");
	await row.getByRole("button", { name: "编辑" }).click();

	const form = page.getByRole("dialog", { name: "编辑运行预设" });
	const token = form.getByRole("combobox", { name: /^api_token / });
	await expect(token).toHaveValue("");
	await expect(token).toHaveAttribute("aria-invalid", "true");
	await expect(token).toHaveAccessibleDescription(/要改成引用项目密钥/);
	await form.getByRole("button", { name: "保存" }).click();
	await expect(form).toBeVisible();
	await token.fill("prod-token");
	await form.getByRole("button", { name: "保存" }).click();
	await expect(form).toBeHidden();
	expect(await listRunPresets(controlPlane, id)).toMatchObject([
		{
			name: "旧预设",
			status: "ok",
			params: [{ name: "api_token", secret: true, secret_ref: "prod-token" }],
		},
	]);
});

test("没有「管理」范围的人（编辑者）：密钥名是普通文本框，没有候选，旁边写着填项目管理员设置的密钥名；保存时控制面照样检查密钥在不在", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane);
	await setProjectSecret(controlPlane, "prod-token", TOKEN);
	await createScenario(controlPlane, "巡检", SCENARIO);
	await signInAs(page.context(), controlPlane, { login: "bob", role: "editor" });
	await page.goto("/orchestrations");

	const dialog = await openPresets(page);
	await dialog.getByRole("button", { name: "新建预设" }).click();
	const form = page.getByRole("dialog", { name: "新建运行预设" });
	await form.getByLabel("名称").fill("生产环境");
	await form.getByRole("checkbox", { name: "预设 api_token" }).check();
	const token = form.getByRole("textbox", { name: /^api_token / });
	await expect(form.getByRole("combobox", { name: /^api_token / })).toHaveCount(0);
	await expect(form.locator("datalist")).toHaveCount(0);
	await expect(token).toHaveAccessibleDescription("填项目管理员设置的密钥名");
	await token.fill("no-such-secret");
	await form.getByRole("button", { name: "保存" }).click();
	await expect(form.getByText("这个项目里没有密钥 no-such-secret")).toBeVisible();
	await token.fill("prod-token");
	await form.getByRole("button", { name: "保存" }).click();
	await expect(form).toBeHidden();
	await expect(dialog.getByRole("list", { name: "运行预设" })).toContainText(
		"api_token = 密钥 prod-token",
	);
});
