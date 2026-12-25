import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures";

// 04-L 开发文档：#1412 的壳层（目录 240 + 间距 16 + 正文 836、四组目录）、页头 OpenAPI 下载入口、
// 代码块（#1399：不自动换行、高 = 行数 × 20 + 16（4px 栅格：mono 13/20 × 2 行 + 上下各 8 py-2）、语法着色）与窄屏目录下拉。

test("页头副标题、目录 240 四组、正文 836、间距 16；OpenAPI 下载入口指向控制面真实文件", async ({
	page,
}) => {
	// 1440 宽在 Linux 的经典滚动条下内容区只有 1077（比设计里的 1092 少 15），正文列会按 minmax 缩到 821；
	// 这里用 1600 宽让内容区超过 1092，验证正文列封顶 836。
	await page.setViewportSize({ width: 1600, height: 900 });
	await page.goto("/docs/quickstart");
	const article = page.getByRole("article", { name: "快速开始" });
	await expect(article.getByRole("heading", { level: 1, name: "快速开始" })).toBeVisible();
	await expect(page.getByText("接入指南 · 节点 SDK · CLI 参考")).toBeVisible();

	const toc = page.getByRole("navigation", { name: "文档目录" });
	await expect(toc).toBeVisible();
	await expect(toc.locator("p")).toHaveText(["开始", "节点 SDK", "CLI 参考", "参考"]);
	await expect(toc.getByRole("link")).toHaveCount(16);
	const current = toc.getByRole("link", { name: "快速开始" });
	await expect(current).toHaveAttribute("aria-current", "page");
	await expect(current).toHaveClass(/selected-row/);

	const tocBox = await toc.boundingBox();
	expect(Math.round(tocBox?.width ?? 0)).toBe(240);
	const articleBox = await article.boundingBox();
	expect(Math.round(articleBox?.width ?? 0)).toBe(836 - 2);
	const cardBox = await article.evaluate((el) => {
		const rect = el.parentElement?.getBoundingClientRect();
		return rect ? { left: rect.left, width: rect.width } : null;
	});
	expect(Math.round(cardBox?.width ?? 0)).toBe(836);
	expect(Math.round((cardBox?.left ?? 0) - ((tocBox?.x ?? 0) + (tocBox?.width ?? 0)))).toBe(16);

	const download = page.getByRole("link", { name: "下载 OpenAPI 规范" });
	await expect(download).toHaveAttribute("href", "/docs/api-client.md");
	await expect(download).toHaveAttribute("download", "api-client.md");
	// 地址指向控制面真实提供的文件：请求 /docs/api-client.md 能拿到 Markdown 原文。
	const fetched = await page.evaluate(async () => {
		const response = await fetch("/docs/api-client.md");
		return { status: response.status, type: response.headers.get("content-type") ?? "" };
	});
	expect(fetched.status).toBe(200);
	expect(fetched.type).toContain("text/markdown");
});

test.describe("固定文档", () => {
	test.use({
		controlPlaneOptions: {
			docsDir: fileURLToPath(new URL("./docs-fixture", import.meta.url)),
			version: "1.2.3",
		},
	});

	test("长代码行不换行、横向滚动，高 = 行数 × 20 + 16（4px 栅格），语法着色和复制按钮都在", async ({
		page,
	}) => {
		await page.goto("/docs/quickstart");
		const article = page.getByRole("article", { name: "快速开始" });
		const block = article.locator('[data-slot="code-block"]').first();
		const pre = block.locator("pre");
		await expect(pre).toHaveCSS("white-space", "pre");
		await expect(pre).toHaveCSS("overflow-x", "auto");
		// 4px 栅格：mono 13/20（text-mono）两行 40 + 上下各 8（py-2）= 56；不裁切，两行都完整露出。
		await expect(pre).toHaveCSS("height", "56px");
		await expect(pre).toHaveCSS("font-size", "13px");
		await expect(pre).toHaveCSS("line-height", "20px");
		const scrolls = await pre.evaluate((el) => el.scrollWidth > el.clientWidth);
		expect(scrolls).toBe(true);
		expect(await pre.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
		await expect(block.locator('[data-token="number"]').first()).toBeVisible();
		await expect(block.getByRole("button", { name: "复制" })).toBeVisible();
	});

	test("窄屏（<1280）目录收起为顶部下拉，选另一页跳到对应路由", async ({ page }) => {
		await page.setViewportSize({ width: 1024, height: 800 });
		await page.goto("/docs/quickstart");
		await expect(page.getByRole("navigation", { name: "文档目录" })).toBeHidden();
		const select = page.getByRole("combobox", { name: "选择文档" });
		await expect(select).toBeVisible();
		await expect(select).toHaveValue("quickstart");
		await select.selectOption("install-agent");
		await expect(page).toHaveURL(/\/docs\/install-agent$/);
		await expect(page.getByRole("article", { name: "安装 Agent" })).toBeVisible();
	});
});
