import type { AssignedTask } from "../../server/test/support/fake-agent.js";
import { nodeCard } from "./editor-support";
import { expect, test } from "./fixtures";
import { runningScenario } from "./monitor-scenario";

// 编排画布的运行状态（#356）：执行中的节点卡片在标题下写此刻在做什么，最外层、开始得最早的动作和已持续多久；
// 节点没有动作时写进度的说明。卡片的可访问名称里带「正在做 X」。

const HOUR_43 = (60 + 43) * 60_000;

test("执行中的节点卡片写出正在做的动作和已持续多久，没有动作时写进度的说明，随推送更新", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, scenarioId, agent, tasks } = await runningScenario(
		controlPlane,
		connectAgent,
		clock,
	);
	const verify = tasks.verify as AssignedTask;
	const now = clock.now().getTime();
	agent.actionSummary(verify, {
		total: 2,
		reported: 2,
		running: [
			{
				id: 1,
				parent: null,
				depth: 0,
				name: "保持 4 小时",
				fields: {},
				...agent.stamp(now - HOUR_43),
			},
			{ id: 2, parent: 1, depth: 1, name: "下单", fields: {}, ...agent.stamp(now - 5) },
		],
	});
	agent.progress(tasks.probe as AssignedTask, 3, 10, "第 3 批");
	await agent.sync();

	await page.goto(`/orchestrations/${scenarioId}?run=${runId}`);
	const verifyCard = nodeCard(page, "verify");
	await expect(verifyCard).toHaveAttribute("data-run", "running");
	const verifyActivity = verifyCard.getByTestId("node-activity");
	await expect(verifyActivity).toContainText("保持 4 小时");
	await expect(verifyActivity).toContainText("1h 43m");
	// 名称里状态后面接着卡片右侧的数字（执行中的进度或已运行时长、已完成的耗时），再是「正在做 X」；
	// verify 是第 2 次尝试：重试是节点的事，不让主指标变成异常（#807），卡片上也不写关注项（#819），名称到这里为止。
	await expect(verifyCard).toHaveAccessibleName(
		/^节点 verify，.+ 执行中 [\d/dhms. ]+ 正在做 保持 4 小时$/,
	);
	// 进度的说明：没有时长。
	const probeCard = nodeCard(page, "probe");
	await expect(probeCard.getByTestId("node-activity")).toContainText("第 3 批");
	await expect(probeCard.getByTestId("node-activity")).not.toContainText(/\d(ms|s|m)\b/);
	await expect(probeCard).toHaveAccessibleName(/ 执行中 [\d/dhms. ]+ 正在做 第 3 批$/);
	// 有主指标的卡片多了一行就长高，仍在子流程区域里面。
	await expect(probeCard.locator("[data-primary-metric]")).toBeVisible();
	const card = await probeCard.boundingBox();
	const region = await page.getByRole("region", { name: "子流程 sub" }).boundingBox();
	expect(card && region && card.y + card.height < region.y + region.height).toBe(true);
	// 已经结束的节点没有这一行。
	await expect(nodeCard(page, "fetch").getByTestId("node-activity")).toHaveCount(0);
	await expect(nodeCard(page, "fetch")).toHaveAccessibleName(
		/^节点 fetch，HTTP 检查 成功 [\d.]+m?s$/,
	);

	// 换了一个最外层的动作：推送过来，卡片跟着变。
	agent.actionSummary(verify, {
		total: 3,
		reported: 3,
		running: [{ id: 3, parent: null, depth: 0, name: "收尾", fields: {}, ...agent.stamp(now) }],
	});
	await expect(verifyCard.getByTestId("node-activity")).toContainText("收尾");
	await expect(verifyCard).toHaveAccessibleName(/ 执行中 [\d/dhms. ]+ 正在做 收尾$/);

	// 动作都结束了、也没有进度：这一行撤掉。
	agent.actionSummary(verify, { total: 3, reported: 3 });
	await expect(verifyCard.getByTestId("node-activity")).toHaveCount(0);
	await expect(verifyCard).toHaveAccessibleName(/^节点 verify，.+ 执行中 [\d/dhms. ]+$/);
});
