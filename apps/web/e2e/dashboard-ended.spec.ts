// 控制台左栏的「最近结束」：失败行写什么、取消的运行、打开失败节点与再次运行。

import type { Page } from "@playwright/test";
import { actAs } from "../../server/test/support/credentials.js";
import type { FakeAgent } from "../../server/test/support/fake-agent.js";
import { type E2eFixtures, expect, test } from "./fixtures";
import { createScenario, publishPackage, scenarioUsing, triggerRun } from "./support";
import { focusWallRun, seedWall } from "./wall-support";

const region = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

/** 最近结束里的一行（失败的行里还有关注项读数的列表项，不算）。 */
const ended = (page: Page) => region(page, "最近结束").locator("li[data-run-status]");

/** 环境里出现过一个运行：触发场景，让 Agent 成功完成它。 */
async function runOnce(
	controlPlane: E2eFixtures["controlPlane"],
	agent: FakeAgent,
	name = "巡检",
): Promise<string> {
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, name, scenarioUsing(agent.name));
	await triggerRun(controlPlane, scenario);
	await agent.succeed(await agent.nextAssign());
	return scenario;
}

const FOCUS_AGENT = {
	name: "agent-a",
	slots: 4,
	installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
};

/** 连上 agent-a，跑出 {@link focusWallRun} 的状态（场景「撮合浸泡」）。 */
async function focusRun(
	{
		controlPlane,
		connectAgent,
		clock,
	}: Pick<E2eFixtures, "controlPlane" | "connectAgent" | "clock">,
	options: Parameters<typeof focusWallRun>[3] & { slots?: number } = {},
) {
	const agent = await connectAgent({ ...FOCUS_AGENT, slots: options.slots ?? FOCUS_AGENT.slots });
	return { agent, ...(await focusWallRun(controlPlane, agent, clock, options)) };
}

test("最近结束的失败行：带关注项的最终值（场景现在的关注项，最多 4 项）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await focusRun({ controlPlane, connectAgent, clock }, { fail: true });
	await page.goto("/p/default");
	const row = ended(page).filter({ hasText: runId.slice(0, 8) });
	await expect(row).toContainText("失败节点 fetch2");
	const values = row.getByRole("list", { name: "关注项读数" }).getByRole("group");
	// 作者写了 7 项，只带前 4 项：有异常的（来源节点失败）在最前，之后是成功的 fetch 的最终值。
	await expect(values).toHaveCount(4);
	await expect(values).toHaveText([
		/^延迟.*来源节点失败$/,
		/^吞吐.*来源节点失败$/,
		/^延迟.*fetch · 最终值$/,
		/^请求数.*fetch · 最终值$/,
	]);
	await expect(values.first()).toHaveAccessibleName(/来自 fetch2（失败）/);
});

test("最近结束：失败的写错误类型、第一个失败的节点、所在链、尝试号和错误信息；成功的只占一行", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { failed, succeeded } = await seedWall({ page, controlPlane, connectAgent, clock });
	await page.goto("/p/default");
	await expect(region(page, "最近结束")).toContainText("最近结束2");
	const [fail, ok] = [ended(page).nth(0), ended(page).nth(1)];
	await expect(fail).toContainText("失败");
	await expect(fail).toContainText("订单链路");
	await expect(fail).toContainText(failed.slice(0, 8));
	await expect(fail).toContainText("timeout");
	await expect(fail).toContainText("失败节点 submit · 主链 · 第 2 次尝试");
	await expect(fail).toContainText("结束于 01-01 08:05 · 耗时 4m 12s");
	await expect(fail).toContainText("等待响应超时：下单接口 30 秒内没有返回");

	await expect(ok).toContainText("成功");
	await expect(ok).toContainText("巡检");
	await expect(ok).toContainText(succeeded.slice(0, 8));
	await expect(ok).toContainText("耗时 2.3s");
	await expect(ok.getByRole("link", { name: "打开失败节点" })).toHaveCount(0);
	const [failBox, okBox] = await Promise.all([fail.boundingBox(), ok.boundingBox()]);
	expect(okBox?.height ?? 0).toBeLessThan((failBox?.height ?? 0) / 2);
});

test("最近结束：取消的运行也只占一行，写结束时间和耗时，没有「打开失败节点」", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent-a" });
	const scenario = await runOnce(controlPlane, agent);
	const run = await triggerRun(controlPlane, scenario);
	const task = await agent.nextAssign();
	clock.advance(3000);
	const cancel = await controlPlane.fetch(`/runs/${run}/cancel`, {
		method: "POST",
		headers: { "content-type": "application/json", ...actAs("tester") },
		body: "{}",
	});
	expect(cancel.ok).toBe(true);
	await agent.nextCancel();
	await agent.cancelled(task);
	await page.goto("/p/default");
	const row = ended(page).filter({ hasText: "已取消" });
	await expect(row).toContainText("巡检");
	await expect(row).toContainText("耗时 3.0s");
	await expect(row.getByRole("button", { name: "再次运行" })).toBeVisible();
	await expect(row.getByRole("link", { name: "打开失败节点" })).toHaveCount(0);
	const [cancelled, succeeded] = await Promise.all([
		row.boundingBox(),
		ended(page).filter({ hasText: "成功" }).boundingBox(),
	]);
	// 只差最后一行没有的 1px 分隔线。
	expect(
		Math.abs((cancelled?.height ?? 0) - (succeeded?.height ?? Number.NaN)),
	).toBeLessThanOrEqual(1);
});

test("最近结束的失败行：「打开失败节点」进入运行监控并选中失败节点，「再次运行」打开带上次参数的运行抽屉", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { failed } = await seedWall({ page, controlPlane, connectAgent, clock });
	await page.goto("/p/default");
	const fail = ended(page).nth(0);
	await fail.getByRole("button", { name: "再次运行" }).click();
	const drawer = page.getByRole("dialog", { name: /再次运行/ });
	await expect(drawer).toContainText("订单链路");
	await drawer.getByRole("button", { name: "取消" }).click();
	await expect(drawer).toHaveCount(0);

	await fail.getByRole("link", { name: "打开失败节点" }).click();
	await expect(page).toHaveURL(new RegExp(`/runs/${failed}\\?.*node=submit`));
	await expect(page).toHaveURL(/view=detail/);
});
