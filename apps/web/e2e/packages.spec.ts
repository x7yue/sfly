import type { Locator } from "@playwright/test";
import { packageArchive, packageMetadata } from "../../server/test/support/package-archive.js";
import { publishIntoPublicProject } from "../../server/test/support/std-package.js";
import { expect, test } from "./fixtures";
import {
	box,
	createScenario,
	expectFocusVisible,
	failApi,
	publishPackage,
	scenarioUsing,
} from "./support";

// 节点包管理页（04-F）：包表 + 详情面板三 tab（概览 / 版本 / 引用）。

test("列表 + 详情：包表选中行、概览里的节点类型与 sha256 短码、版本 tab 的版本行", async ({
	page,
	controlPlane,
	clock,
}) => {
	await publishPackage(controlPlane, { version: "1.2.0" });
	clock.advance(3_600_000);
	await publishPackage(controlPlane, {
		version: "1.3.0",
		nodes: [
			{
				name: "http_check",
				title: "HTTP 检查",
				entry: "demo_checks.http:http_check",
				inputs: {
					type: "object",
					properties: { url: { type: "string" }, method: { type: "string" } },
					required: ["url"],
					order: ["url", "method"],
				},
				outputs: {
					type: "object",
					properties: { status: {}, body: {} },
					order: ["status", "body"],
				},
			},
		],
	});
	await publishPackage(controlPlane, { name: "alpha-tools", version: "0.1.0" });
	await createScenario(controlPlane, "a", scenarioUsing("x", "1.2.0"));
	await createScenario(controlPlane, "b", scenarioUsing("x", "1.2.0"));

	await page.goto("/packages");
	const table = page.getByRole("table", { name: "节点包表" });
	await expect(table.getByRole("columnheader")).toHaveText(["包名", "来源", "引用数"]);
	const rows = table.locator("tbody tr");
	await expect(rows).toHaveCount(2);
	await expect(rows.nth(0)).toContainText("alpha-tools");
	await expect(rows.nth(0)).toContainText("v0.1.0");
	await expect(rows.nth(1)).toContainText("demo-checks");
	await expect(rows.nth(1)).toContainText("v1.3.0");
	// 引用数是各版本场景锁定数之和。
	await expect(rows.nth(1).getByRole("cell").nth(2)).toHaveText("2");
	// 默认选中第一个包。
	await expect(rows.nth(0)).toHaveAttribute("data-state", "selected");

	await rows
		.nth(1)
		.getByRole("link", { name: /demo-checks/ })
		.click();
	await expect(page).toHaveURL(/\/packages\?name=demo-checks&tab=overview$/);
	await expect(rows.nth(1)).toHaveAttribute("data-state", "selected");
	const detail = page.getByRole("region", { name: "demo-checks 详情" });
	// 概览：包 ID、来源（sha256 短码）、发布时间与版本、大小；完整 sha256 在 title 里。
	await expect(detail).toContainText("包 ID");
	// sha256 短码是归档字节的确定性哈希（packageArchive 固定文件时间、字节稳定）：这份 1.3.0 元数据（带 method 的自定义节点）
	// 打包后的实测短码是 288f…e46c。旧的 6792…ecb0 与当前归档字节对不上（写于 04-F 初版后一直没同步）。
	await expect(detail).toContainText("本项目 · sha256:288f…e46c");
	await expect(detail).toContainText("v1.3.0");
	await expect(detail).toContainText("01-01 09:00 · v1.3.0");
	const shaTitle = await detail.locator("dd[title]").first().getAttribute("title");
	expect(shaTitle).toMatch(/^[0-9a-f]{64}$/);
	await expect(detail.getByRole("table", { name: "节点类型" }).getByRole("row")).toHaveText([
		"节点类型输入输出指标与图表",
		"http_checkHTTP 检查url* · methodstatus · body没有声明指标",
	]);
	// `*` 有图例；输入的 * 是必填。
	await expect(detail).toContainText("名字后面带 * 的：输入必填，输出一定会有。");
	await expect(detail.getByTitle("必填")).toHaveCount(1);

	// 版本 tab：当前 / 最新标签、时间、大小、锁定说明、设为当前。
	await detail.getByRole("tab", { name: /版本/ }).click();
	await expect(page).toHaveURL(/\/packages\?name=demo-checks&tab=versions$/);
	const versions = detail.getByRole("table", { name: "版本" }).getByRole("row");
	await expect(versions.nth(0)).toHaveText("版本发布时间大小sha256场景锁定操作");
	await expect(versions.nth(1)).toHaveAttribute("data-state", "selected");
	await expect(versions.nth(1)).toContainText("1.3.0");
	await expect(versions.nth(1)).toContainText("当前");
	await expect(versions.nth(1)).toContainText("最新");
	await expect(versions.nth(1)).toContainText("01-01 09:00");
	await expect(versions.nth(1)).toContainText("没有场景锁定这个版本");
	await expect(versions.nth(2)).toContainText("1.2.0");
	await expect(versions.nth(2)).toContainText("01-01 08:00");
	await expect(versions.nth(2)).toContainText("2 个场景锁定了这个版本");
	await expect(versions.nth(2).getByRole("button", { name: "设为当前" })).toBeVisible();

	// 切换到旧版本：详情跟着换，链接可以分享；tab 留在版本。
	await versions.nth(2).getByRole("link", { name: "1.2.0" }).click();
	await expect(page).toHaveURL(
		/\/packages\?name=demo-checks&tab=versions&version=1\.2\.0$|version=1\.2\.0&tab=versions$/,
	);
	await expect(versions.nth(2)).toHaveAttribute("data-state", "selected");
	await expect(versions.nth(2)).toContainText("当前");
	await expect(detail.getByRole("link", { name: "1.2.0" })).toHaveAttribute("aria-current", "page");

	// 概览跟着当前版本换：发布时间、大小、节点类型都是 1.2.0 的。
	await detail.getByRole("tab", { name: "概览" }).click();
	await expect(detail).toContainText("01-01 08:00 · v1.2.0");
	await expect(detail.getByRole("table", { name: "节点类型" }).getByRole("row")).toHaveText([
		"节点类型输入输出指标与图表",
		"http_checkHTTP 检查url* · expectstatus没有声明指标",
		"pingpinghost*alive没有声明指标",
	]);

	await page.reload();
	await expect(detail.getByRole("table", { name: "节点类型" })).toBeVisible();
	await expect(detail).toContainText("01-01 08:00 · v1.2.0");
	await detail.getByRole("tab", { name: /版本/ }).click();
	await expect(detail.getByRole("link", { name: "1.2.0" })).toHaveAttribute("aria-current", "page");
});

test("1920 宽下是主从分栏：左侧 380 的节点包列表 + 右侧详情工作区，点行选中联动右侧详情；窄屏回退成上下排", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane, { name: "alpha-tools", version: "0.1.0" });
	await publishPackage(controlPlane, { version: "1.2.0" });
	await page.setViewportSize({ width: 1920, height: 1080 });
	await page.goto("/packages?name=demo-checks");
	const table = page.locator('[data-slot="package-table"]');
	const detail = page.getByRole("region", { name: "demo-checks 详情" });
	await expect(detail.getByRole("table", { name: "节点类型" })).toBeVisible();
	const listBox = await box(table);
	const detailBox = await box(detail);
	// 左列表 380 宽，右详情在它右边，吃掉剩下的宽度（远宽于列表）。
	expect(Math.round(listBox.width)).toBe(380);
	expect(detailBox.x).toBeGreaterThan(listBox.x + listBox.width);
	expect(Math.round(detailBox.y)).toBe(Math.round(listBox.y));
	expect(detailBox.width).toBeGreaterThan(1100);
	// 概览的元信息条是一行横向排的；节点类型表占满详情宽度。
	const meta = await box(detail.locator('[data-slot="package-meta"]'));
	expect(meta.height).toBeLessThanOrEqual(48);
	expect(Math.round(meta.width)).toBeGreaterThan(detailBox.width - 60);
	// 点左侧列表另一行的非链接区域选中它，右侧详情跟着换。
	const rows = page.getByRole("table", { name: "节点包表" }).locator("tbody tr");
	await rows.nth(0).getByRole("cell").nth(2).click();
	await expect(page).toHaveURL(/\/packages\?name=alpha-tools&tab=overview$/);
	await expect(page.getByRole("region", { name: "alpha-tools 详情" })).toBeVisible();

	// 1280 宽（低于 2xl）：回退成上下排，详情在列表下面。
	await page.setViewportSize({ width: 1280, height: 800 });
	const narrowList = await box(table);
	const narrowDetail = await box(page.getByRole("region", { name: "alpha-tools 详情" }));
	expect(narrowDetail.y).toBeGreaterThan(narrowList.y + narrowList.height);
});

test("节点类型的「指标与图表」列：列出每个带标签的指标和它的标签键", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane, {
		nodes: [
			{
				name: "proc_mon",
				title: "进程监控",
				entry: "demo_checks.proc:proc_mon",
				inputs: { type: "object", properties: {} },
				outputs: { type: "object", properties: {} },
				metrics: [
					{ name: "cpu", unit: "%", kind: "gauge" },
					{ name: "cpu_by_process", unit: "%", kind: "gauge", labels: ["pid", "name"] },
					{ name: "io_by_disk", unit: "B/s", kind: "counter", labels: ["disk", "direction"] },
				],
				charts: [{ title: "CPU", type: "line", metrics: ["cpu", "cpu_by_process"] }],
				primary_metric: "cpu",
			},
		],
	});
	await page.goto("/packages?name=demo-checks");
	const table = page
		.getByRole("region", { name: "demo-checks 详情" })
		.getByRole("table", { name: "节点类型" });
	await expect(table.getByRole("columnheader")).toHaveText([
		"节点类型",
		"输入",
		"输出",
		"指标与图表",
	]);
	const cell = table
		.getByRole("row", { name: /proc_mon/ })
		.getByRole("cell")
		.nth(3);
	await expect(cell.getByRole("list", { name: "标签键" }).getByRole("listitem")).toHaveText([
		"标签键 cpu_by_process：pid · name",
		"标签键 io_by_disk：disk · direction",
	]);
	// 带标签的累计值也默认画折线。
	await expect(cell).toContainText("2 张图表 · 主指标 cpuCPU · io_by_disk 默认");
	await expect(cell.getByTitle("折线：io_by_disk")).toBeVisible();
});

test("还没有节点包时显示空状态和发布命令，链接到开发文档", async ({ page }) => {
	await page.goto("/packages");
	const empty = page.getByRole("region", { name: "还没有发布节点包" });
	await expect(empty).toContainText("uv run sfly publish");
	// 页头仍有唯一 accent 主按钮「导入节点包」。
	await expect(page.getByRole("button", { name: "导入节点包" })).toHaveAttribute(
		"data-variant",
		"primary",
	);

	await empty.getByRole("link", { name: "快速开始", exact: true }).click();
	await expect(page).toHaveURL(/\/docs\/quickstart$/);
	await expect(page.getByRole("article", { name: "快速开始" })).toBeVisible();

	await page.goBack();
	await page
		.getByRole("region", { name: "还没有发布节点包" })
		.getByRole("link", { name: "发布", exact: true })
		.click();
	await expect(page).toHaveURL(/\/docs\/publish$/);
	await expect(page.getByRole("article", { name: "发布" })).toBeVisible();
});

test("加载失败时显示错误，可以重试", async ({ page, controlPlane }) => {
	await publishPackage(controlPlane);
	const outage = await failApi(page, "/projects/default/packages");
	await page.goto("/packages");
	await expect(page.getByRole("alert")).toContainText("无法加载节点包");
	await outage.restore();
	await page.getByRole("button", { name: "重试" }).click();
	await expect(page.getByRole("table", { name: "节点包表" })).toContainText("demo-checks");
});

test("列表页的键盘：J / K 在节点包之间移动，Enter 显示详情；没有搜索框，/ 不起作用", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane, { name: "alpha-tools", version: "0.1.0" });
	await publishPackage(controlPlane, { version: "1.2.0" });
	await page.goto("/packages");
	const table = page.getByRole("table", { name: "节点包表" });
	const alpha = table.getByRole("link", { name: /alpha-tools/ });
	const demo = table.getByRole("link", { name: /demo-checks/ });
	await expect(alpha).toBeVisible();

	await page.keyboard.press("/");
	await expect(page.locator("input:focus")).toHaveCount(0);
	await page.keyboard.press("j");
	await expectFocusVisible(alpha);
	await page.keyboard.press("j");
	await expectFocusVisible(demo);
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(/\/packages\?name=demo-checks&tab=overview$/);
	await expect(page.getByRole("region", { name: "demo-checks 详情" })).toBeVisible();
	await expectFocusVisible(demo);
	await page.keyboard.press("k");
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(/\/packages\?name=alpha-tools&tab=overview$/);
	await expect(page.getByRole("region", { name: "alpha-tools 详情" })).toBeVisible();
});

test("选中的包与选中的版本都是中性高亮加左侧白条，悬停时仍是选中的样子", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane, { version: "1.2.0" });
	await publishPackage(controlPlane, { version: "1.3.0" });
	await page.goto("/packages?name=demo-checks&tab=versions");
	const detail = page.getByRole("region", { name: "demo-checks 详情" });
	const row = page.getByRole("table", { name: "节点包表" }).locator('tr[data-state="selected"]');
	const versionRow = detail
		.getByRole("table", { name: "版本" })
		.locator('tr[data-state="selected"]');
	await expect(row).toHaveCount(1);
	await expect(versionRow).toHaveCount(1);
	const look = (el: Locator) =>
		el.evaluate((node) => {
			const style = getComputedStyle(node);
			return { background: style.backgroundColor, shadow: style.boxShadow };
		});
	const selected = await look(row);
	expect(selected.shadow).not.toBe("none");
	expect(await look(versionRow)).toEqual(selected);
	await versionRow.hover();
	expect(await look(versionRow)).toEqual(selected);
	await row.hover();
	expect(await look(row)).toEqual(selected);
});

test("节点类型的输入输出折行时分隔点只在行尾，不会落在行首", async ({ page, controlPlane }) => {
	const inputs = [
		"ready_file",
		"report_file",
		"seconds",
		"artifacts",
		"release_file",
		"request_timeout_ms",
		"response_body_file",
		"queue_timeout",
		"retry_backoff_ms",
		"max_attempts",
	];
	await publishPackage(controlPlane, {
		nodes: Array.from({ length: 14 }, (_, i) => ({
			name: `wait_cancel_${i}`,
			title: "等待取消",
			entry: `demo_checks.wait:wait_cancel_${i}`,
			inputs: {
				type: "object",
				properties: Object.fromEntries(inputs.map((key) => [key, { type: "string" }])),
				required: ["ready_file", "report_file"],
				order: inputs,
			},
			outputs: { type: "object", properties: { status: {}, body: {} }, order: ["status", "body"] },
		})),
	});
	await publishPackage(controlPlane, { name: "alpha-tools", version: "0.1.0" });

	await page.setViewportSize({ width: 1280, height: 420 });
	await page.goto("/packages?name=demo-checks");
	await expect(page.getByRole("table", { name: "节点类型" })).toBeVisible();
	const lines = await page
		.getByRole("table", { name: "节点类型" })
		.getByRole("row")
		.nth(1)
		.getByRole("cell")
		.nth(1)
		.locator("span.whitespace-nowrap")
		.evaluateAll((items) =>
			items.map((item) => {
				const texts: Text[] = [];
				const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
				for (let node = walker.nextNode(); node; node = walker.nextNode()) texts.push(node as Text);
				const lineOf = (node: Text | undefined, offset: number) => {
					if (!node) return Number.NaN;
					const range = document.createRange();
					range.setStart(node, offset);
					range.setEnd(node, offset + 1);
					return Math.round(range.getBoundingClientRect().top);
				};
				const last = texts.at(-1);
				return {
					first: lineOf(texts[0], 0),
					last: lineOf(last, (last?.length ?? 1) - 1),
					text: item.textContent ?? "",
				};
			}),
		);
	expect(lines.length).toBe(inputs.length);
	expect(new Set(lines.map((l) => l.first)).size).toBeGreaterThan(1);
	expect(lines.every((l) => l.first === l.last)).toBe(true);
	expect(lines.slice(0, -1).every((l) => l.text.endsWith(" ·"))).toBe(true);
});

test("只有公共项目的包时，来源列写着「公共项目」，详情也标出公共项目", async ({
	page,
	controlPlane,
}) => {
	await publishIntoPublicProject(
		controlPlane,
		packageArchive(packageMetadata({ name: "sfly-std", version: "0.4.0" })),
		{ name: "sfly-std", version: "0.4.0" },
	);
	await page.goto("/packages");
	const table = page.getByRole("table", { name: "节点包表" });
	await expect(table.locator("tbody tr")).toHaveCount(1);
	const row = table.locator("tbody tr").first();
	await expect(row).toContainText("sfly-std");
	await expect(row.getByRole("cell").nth(1)).toHaveText("公共项目");
	const detail = page.getByRole("region", { name: "sfly-std 详情" });
	await expect(detail).toContainText("公共项目");
});

test("公共项目里的包排在本项目后面，标着「公共项目」（#501）", async ({ page, controlPlane }) => {
	await publishPackage(controlPlane, { name: "my-checks", version: "1.0.0" });
	await page.goto("/packages");
	const table = page.getByRole("table", { name: "节点包表" });
	await expect(table.locator("tbody tr")).toHaveCount(1);
	await expect(table.locator("tbody tr").first().getByRole("cell").nth(1)).toHaveText("本项目");
	await expect(page.getByRole("region", { name: "my-checks 详情" })).not.toContainText("公共项目");

	await publishIntoPublicProject(
		controlPlane,
		packageArchive(packageMetadata({ name: "sfly-std", version: "0.4.0" })),
		{ name: "sfly-std", version: "0.4.0" },
	);
	await page.reload();
	const rows = table.locator("tbody tr");
	await expect(rows).toHaveCount(2);
	await expect(rows.nth(0)).toContainText("my-checks");
	await expect(rows.nth(1)).toContainText("sfly-std");
	await expect(rows.nth(1).getByRole("cell").nth(1)).toHaveText("公共项目");

	await rows
		.nth(1)
		.getByRole("link", { name: /sfly-std/ })
		.click();
	await expect(page.getByRole("region", { name: "sfly-std 详情" })).toContainText("公共项目");
});
