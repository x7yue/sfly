import type { Page } from "@playwright/test";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import { dock, editorDocument, inspector, nodeCard, openEditor } from "./editor-support";
import { expect, test } from "./fixtures";
import { createScenario, publishPackage } from "./support";
import { showCanvases, twoVersions } from "./versions-support";

// 编排画布读场景（#820）：卡片第二行写节点类型的标题，检查器不重复显示名称，检查状态只写在左上，小地图默认收起。

const minimap = (page: Page) => page.locator(".react-flow__minimap");
const subtitle = (page: Page, id: string) => nodeCard(page, id).locator("[data-node-subtitle]");

/** editorDocument 加上显示名称和备注：fetch 起了名，ping 写了两句备注；`host` 改掉 ping 的输入。 */
const readingDocument = (host?: string) => ({
	...editorDocument,
	nodes: editorDocument.nodes.map((n) =>
		n.id === "fetch"
			? { ...n, display_name: "拉取快照" }
			: n.id === "ping"
				? { ...n, note: "确认下游在线。超时就重试", ...(host && { inputs: { host } }) }
				: n,
	),
});

/** 新建一个 readingDocument 的场景并打开（节点包要先发布）。 */
async function openReading(page: Page, cp: TestControlPlane, name: string, host?: string) {
	const id = await createScenario(cp, name, readingDocument(host));
	await openEditor(page, id);
}

test("卡片第二行：有显示名称时写节点类型的标题，类型标题已是卡片标题时写备注的第一句，都没有时写节点 ID；不写参数和引用", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane);
	await openReading(page, controlPlane, "读场景");
	await expect(subtitle(page, "fetch")).toHaveText("HTTP 检查");
	await expect(subtitle(page, "fetch")).toHaveAttribute("data-node-subtitle", "type");
	await expect(subtitle(page, "ping")).toHaveText("确认下游在线。");
	await expect(subtitle(page, "ping")).toHaveAttribute("data-node-subtitle", "note");
	await expect(subtitle(page, "sub_entry")).toHaveText("子流程入口");
	await expect(subtitle(page, "entry")).toHaveText("entry");
	await expect(subtitle(page, "entry")).toHaveAttribute("data-node-subtitle", "id");
	// 参数、映射和引用只在检查器里看。
	await expect(nodeCard(page, "ping")).not.toContainText("nodes.fetch");
	await expect(nodeCard(page, "fetch")).not.toContainText("example.test");
	await expect(nodeCard(page, "dispatch")).not.toContainText("映射");
	await expect(nodeCard(page, "entry")).not.toContainText("biz_date");
});

test("检查器：标题写节点类型，显示名称只出现在输入框里；包节点的类型和版本放得下时写全", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane);
	await openReading(page, controlPlane, "读场景");
	await nodeCard(page, "fetch").click();
	const panel = inspector(page);
	await expect(panel.getByRole("textbox", { name: "显示名称" })).toHaveValue("拉取快照");
	await expect(panel.getByRole("heading", { level: 2 })).toHaveText("HTTP 检查");
	await expect(panel.getByText("拉取快照")).toHaveCount(0);
	const type = panel
		.locator('[data-slot="truncate"]')
		.filter({ hasText: "demo-checks/http_check@1.2.0" });
	await expect(type).toHaveText("demo-checks/http_check@1.2.0");
	await expect(type).not.toHaveAttribute("data-truncated", "true");
});

test("检查状态只写在左上：没有问题时场景设置里没有「检查」这一节，有问题时这一节只列问题", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane);
	await openReading(page, controlPlane, "读场景");
	await page.getByRole("button", { name: "检查通过" }).click();
	const panel = inspector(page);
	await expect(panel.getByRole("heading", { name: "场景设置" })).toBeVisible();
	await expect(panel.getByRole("heading", { name: "检查", exact: true })).toHaveCount(0);
	await expect(panel.getByText("检查通过")).toHaveCount(0);

	// 引用了不存在的节点：左上是警告条数，「检查」节列出这条警告，不再写一遍条数。
	await openReading(page, controlPlane, "引用写错的场景", "${{ nodes.nope.outputs.x }}");
	await page.getByRole("button", { name: /条警告/ }).click();
	await expect(panel.getByRole("heading", { name: "检查", exact: true })).toBeVisible();
	await expect(panel).toContainText("nope");
	await expect(panel.getByText(/条警告/)).toHaveCount(0);
});

test("小地图默认收起，按 M 打开，刷新后记住；版本对比的画布不跟着打开", async ({
	page,
	controlPlane,
	clock,
}) => {
	const id = await twoVersions(controlPlane, clock);
	await openEditor(page, id, "report");
	const button = dock(page).getByRole("button", { name: "小地图" });
	await expect(minimap(page)).toHaveCount(0);
	await expect(button).toHaveAttribute("aria-pressed", "false");

	await page.keyboard.press("m");
	await expect(minimap(page)).toBeVisible();
	await expect(button).toHaveAttribute("aria-pressed", "true");
	await page.reload();
	await expect(nodeCard(page, "report")).toBeVisible();
	await expect(minimap(page)).toBeVisible();

	// 版本对比的窄画布不读这份记忆，打开时收起。
	await page.goto(`/orchestrations/${id}/versions`);
	await showCanvases(page);
	await expect(page.getByRole("region", { name: "版本 2（只读）" })).toBeVisible();
	await expect(page.locator('[data-node-id="report"]')).toBeVisible();
	await expect(minimap(page)).toHaveCount(0);

	// 收起也记住。
	await openEditor(page, id, "report");
	await expect(minimap(page)).toBeVisible();
	await page.keyboard.press("m");
	await expect(minimap(page)).toHaveCount(0);
	await page.reload();
	await expect(nodeCard(page, "report")).toBeVisible();
	await expect(minimap(page)).toHaveCount(0);
});
