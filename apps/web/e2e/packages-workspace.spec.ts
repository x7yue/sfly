import { expect, test } from "./fixtures";
import { createScenario, publishPackage, scenarioUsing } from "./support";

// 节点包管理页（04-F）：包表选中行、详情三 tab（概览 / 版本 / 引用）与「导入节点包」弹窗。

test("详情三 tab：概览 / 版本 / 引用；引用列出场景与场景版本，刷新后仍在引用 tab", async ({
	page,
	controlPlane,
	clock,
}) => {
	await publishPackage(controlPlane, { version: "1.2.0" });
	clock.advance(3_600_000);
	await publishPackage(controlPlane, { version: "1.3.0" });
	await createScenario(controlPlane, "混合压测", scenarioUsing("x", "1.2.0"));
	await createScenario(controlPlane, "冒烟回归", scenarioUsing("x", "1.2.0"));
	// 不用这个节点包的场景不列进引用。
	await createScenario(controlPlane, "空场景");

	await page.goto("/packages?name=demo-checks");
	const detail = page.getByRole("region", { name: "demo-checks 详情" });
	// 默认概览：包 ID、来源、发布时间与版本、节点类型。
	await expect(detail.getByRole("tab", { name: "概览" })).toHaveAttribute("data-active", "");
	await expect(detail).toContainText("包 ID");
	await expect(detail).toContainText("demo-checks");
	// sha256 短码是归档字节的确定性哈希：packageArchive 固定本地时间分量（2026-01-01 00:00:00），跨时区字节稳定。
	// 默认节点元数据的 1.3.0 打包后短码是 2b62…afbf（537 字节），任意 TZ 下都相同。
	await expect(detail).toContainText("本项目 · sha256:2b62…afbf");
	await expect(detail).toContainText("01-01 09:00 · v1.3.0");
	await expect(detail.getByRole("table", { name: "节点类型" })).toBeVisible();
	// tab 计数：版本 2、引用 2（两个场景都锁了 1.2.0）。
	await expect(detail.getByRole("tab", { name: /版本/ })).toContainText("2");
	await expect(detail.getByRole("tab", { name: /引用/ })).toContainText("2");

	// 版本 tab。
	await detail.getByRole("tab", { name: /版本/ }).click();
	await expect(page).toHaveURL(/tab=versions/);
	const versions = detail.getByRole("table", { name: "版本" });
	await expect(versions.locator("tbody tr")).toHaveCount(2);
	await expect(versions.locator('tr[data-state="selected"]')).toContainText("1.3.0");
	await expect(versions.locator('tr[data-state="selected"]')).toContainText("当前");
	await expect(versions.locator('tr[data-state="selected"]')).toContainText("最新");
	const oldRow = versions.locator("tbody tr", { hasText: "1.2.0" });
	await expect(oldRow).toContainText("2 个场景锁定了这个版本");

	// 「设为当前」切换版本，地址带上 version。
	await oldRow.getByRole("button", { name: "设为当前" }).click();
	await expect(page).toHaveURL(/name=demo-checks/);
	await expect(page).toHaveURL(/version=1\.2\.0/);
	await expect(page).toHaveURL(/tab=versions/);
	await expect(versions.locator('tr[data-state="selected"]')).toContainText("1.2.0");
	await expect(versions.locator('tr[data-state="selected"]')).toContainText("当前");

	// 引用 tab：场景名与场景版本，不引用的不列。
	await detail.getByRole("tab", { name: /引用/ }).click();
	await expect(page).toHaveURL(/tab=refs/);
	const refs = detail.getByRole("table", { name: "场景引用" });
	await expect(refs.locator("tbody tr")).toHaveCount(2);
	await expect(refs).toContainText("混合压测");
	await expect(refs).toContainText("冒烟回归");
	await expect(refs).not.toContainText("空场景");
	await expect(refs.locator("tbody tr").first()).toContainText("v1");

	// 刷新后留在引用 tab。
	await page.reload();
	await expect(detail.getByRole("tab", { name: /引用/ })).toHaveAttribute("data-active", "");
	await expect(detail.getByRole("table", { name: "场景引用" })).toContainText("混合压测");

	// 场景链接跳到场景页。
	await detail.getByRole("link", { name: "混合压测" }).click();
	await expect(page).toHaveURL(/\/p\/default\/orchestrations\/[^/?]+/);
});

test("选中包：点表格行选中，行带 data-state=selected 与左侧 2px accent 竖条；换包时重置版本、保留 tab", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane, { name: "alpha-tools", version: "0.1.0" });
	await publishPackage(controlPlane, { version: "1.2.0" });
	await publishPackage(controlPlane, { version: "1.3.0" });

	await page.goto("/packages?name=demo-checks&version=1.2.0&tab=versions");
	const table = page.getByRole("table", { name: "节点包表" });
	const alpha = table.locator('tr[data-package="alpha-tools"]');
	const demo = table.locator('tr[data-package="demo-checks"]');
	await expect(demo).toHaveAttribute("data-state", "selected");
	await expect(alpha).not.toHaveAttribute("data-state", "selected");
	// 选中行有左侧竖条（boxShadow 不是 none）。
	const shadow = await demo.evaluate((node) => getComputedStyle(node).boxShadow);
	expect(shadow).not.toBe("none");
	// 地址里的 version 决定版本 tab 哪一行是当前。
	await expect(
		page
			.getByRole("region", { name: "demo-checks 详情" })
			.locator('table[aria-label="版本"] tr[data-state="selected"]'),
	).toContainText("1.2.0");

	// 点行本身（不是链接）也能选中。
	await alpha.getByRole("cell").nth(2).click();
	await expect(page).toHaveURL(/\/packages\?name=alpha-tools&tab=versions$/);
	await expect(alpha).toHaveAttribute("data-state", "selected");
	await expect(demo).not.toHaveAttribute("data-state", "selected");
	await expect(page.getByRole("region", { name: "alpha-tools 详情" })).toBeVisible();
	// tab 保留在版本，旧包的 version 参数被清掉。
	await expect(page.getByRole("tab", { name: /版本/ })).toHaveAttribute("data-active", "");

	// 点包名链接（主链接）也选中这一行，并联动右侧详情。
	await demo.getByRole("link", { name: /demo-checks/ }).click();
	await expect(page).toHaveURL(/\/packages\?name=demo-checks&tab=versions$/);
	await expect(demo).toHaveAttribute("data-state", "selected");
	await expect(page.getByRole("region", { name: "demo-checks 详情" })).toBeVisible();
});

test("页头唯一 accent 主按钮「导入节点包」打开弹窗，给出发布命令与文档链接", async ({ page }) => {
	await page.goto("/packages");
	const buttons = page.locator('button[data-variant="primary"]');
	await expect(buttons).toHaveCount(1);
	await expect(buttons).toHaveText("导入节点包");
	await buttons.click();
	const dialog = page.getByRole("dialog", { name: "导入节点包" });
	await expect(dialog).toBeVisible();
	await expect(dialog).toContainText("uv run sfly publish");
	await expect(dialog).toContainText("命令行");
	await expect(dialog.getByRole("link", { name: "快速开始" })).toBeVisible();
	await expect(dialog.getByRole("link", { name: "发布" })).toBeVisible();
	// 页头右上角的 X 也叫「关闭」，页脚那个是弹窗自己的关闭按钮。
	await dialog.getByRole("button", { name: "关闭" }).last().click();
	await expect(dialog).toHaveCount(0);
	// 关掉后焦点回到页头主按钮。
	await expect(buttons).toBeFocused();
});
