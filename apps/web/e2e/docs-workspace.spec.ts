import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures";

// 04-L 开发文档（Wave 3 三栏 Wiki）：左侧目录 240 + 间距 16 + 正文列 920（2xl 下在中间居中）+ 右侧本页目录 220、
// 页头 OpenAPI 下载入口、代码块（#1399：不自动换行、高 = 行数 × 20 + 16（4px 栅格）、语法着色）与窄屏目录下拉。

test("页头副标题、目录 240 四组、正文 920 居中、本页目录 220、三栏；OpenAPI 下载入口指向控制面真实文件", async ({
	page,
}) => {
	// 1920×1080 主流桌面：三栏（240 + 16 + 920 居中在剩余空间 + 16 + 220）。
	await page.setViewportSize({ width: 1920, height: 1080 });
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
	expect(Math.round(articleBox?.width ?? 0)).toBe(920 - 2);
	const cardBox = await article.evaluate((el) => {
		const rect = el.parentElement?.getBoundingClientRect();
		return rect ? { left: rect.left, width: rect.width } : null;
	});
	expect(Math.round(cardBox?.width ?? 0)).toBe(920);

	// 右侧本页目录：220 宽，从当前文档的 h2 / h3 提取；正文列在目录右侧与本页目录左侧之间居中（两侧留白相等，各 ≥ 16）。
	const outline = page.getByRole("navigation", { name: "本页目录" });
	await expect(outline).toBeVisible();
	const outlineBox = await outline.boundingBox();
	expect(Math.round(outlineBox?.width ?? 0)).toBe(220);
	await expect(outline.getByRole("link").first()).toHaveAttribute("aria-current", "location");
	const gapLeft = (cardBox?.left ?? 0) - ((tocBox?.x ?? 0) + (tocBox?.width ?? 0));
	const gapRight = (outlineBox?.x ?? 0) - ((cardBox?.left ?? 0) + (cardBox?.width ?? 0));
	expect(gapLeft).toBeGreaterThanOrEqual(16);
	expect(Math.abs(gapLeft - gapRight)).toBeLessThanOrEqual(1);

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

test("本页目录：点一条平滑跳到那个标题，并高亮当前读到的节", async ({ page }) => {
	await page.setViewportSize({ width: 1920, height: 1080 });
	await page.goto("/docs/quickstart");
	const article = page.getByRole("article", { name: "快速开始" });
	const outline = page.getByRole("navigation", { name: "本页目录" });
	const target = article.getByRole("heading", { level: 2, name: "读取原文" });
	await expect(outline.getByRole("link", { name: "读取原文" })).toBeVisible();
	await outline.getByRole("link", { name: "读取原文" }).click();
	await expect(outline.getByRole("link", { name: "读取原文" })).toHaveAttribute(
		"aria-current",
		"location",
	);
	await expect(target).toBeInViewport();
});

test("文档目录搜索：按 / 聚焦搜索框，输入过滤目录；输入框里打 / 不拦截", async ({ page }) => {
	await page.setViewportSize({ width: 1920, height: 1080 });
	await page.goto("/docs/quickstart");
	const toc = page.getByRole("navigation", { name: "文档目录" });
	const search = toc.getByRole("searchbox", { name: "搜索文档" });
	await expect(search).toBeVisible();
	await page.keyboard.press("/");
	await expect(search).toBeFocused();
	await page.keyboard.type("部署");
	await expect(toc.getByRole("link")).toHaveText(["部署控制面"]);
	// 搜索框里再按 / 是普通输入字符（不触发快捷键）
	await page.keyboard.type("/");
	await expect(search).toHaveValue("部署/");
	await expect(toc.getByRole("link")).toHaveCount(0);
	await expect(toc.getByText("没有匹配的文档")).toBeVisible();
	await search.fill("");
	await expect(toc.getByRole("link")).toHaveCount(16);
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
