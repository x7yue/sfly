import type { Page } from "@playwright/test";
import { actAs } from "../../server/test/support/credentials.js";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import { createEditorScenario } from "./editor-support";
import { expect, test } from "./fixtures";
import { box, createScenario } from "./support";
import { saveSecondVersion, secondVersion, showCanvases } from "./versions-support";

// 版本历史页的版式：画布默认收起，展开后有足够的高度；上方差异晚到时面板高度固定、画布不动；差异里的文字不在字母中间断开。

const pane = (page: Page, n: number) => page.getByRole("region", { name: `版本 ${n}（只读）` });

test("只有一个版本时：画布收起，按钮写「查看画布」；展开后只有一块画布，至少 360px 高、在视野里（#813）", async ({
	page,
	controlPlane,
}) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	const id = await createEditorScenario(controlPlane);
	await page.goto(`/orchestrations/${id}/versions`);
	await expect(page.getByRole("list", { name: "版本" }).getByRole("listitem")).toHaveCount(1);
	await expect(pane(page, 1)).toHaveCount(0);
	await expect(page.getByRole("button", { name: "对照画布" })).toHaveCount(0);

	await showCanvases(page);
	await expect(pane(page, 1)).toBeVisible();
	await expect(page.getByRole("region", { name: /^版本 \d+（只读）$/ })).toHaveCount(1);
	const canvas = await box(pane(page, 1));
	expect(canvas.height).toBeGreaterThanOrEqual(360);
	await expect(pane(page, 1)).toBeInViewport({ ratio: 0.9 });
});

test("还没有版本时「打开编排画布」只有一个，在空状态里；有版本时在页头（#1061）", async ({
	page,
	controlPlane,
}) => {
	const empty = await createScenario(controlPlane, "还没保存的场景");
	await page.goto(`/orchestrations/${empty}/versions`);
	await expect(page.getByText("还没有保存过版本")).toBeVisible();
	const open = page.getByRole("link", { name: "打开编排画布" });
	await expect(open).toHaveCount(1);
	await open.click();
	await expect(page).toHaveURL(new RegExp(`/orchestrations/${empty}$`));

	const saved = await createEditorScenario(controlPlane);
	await page.goto(`/orchestrations/${saved}/versions`);
	await expect(page.getByRole("list", { name: "版本" })).toBeVisible();
	await expect(page.getByRole("link", { name: "打开编排画布" })).toHaveCount(1);
});

test("版本差异里的文字在空格处折行，不在单词中间断开", async ({ page, controlPlane }) => {
	const id = await createEditorScenario(controlPlane);
	const longUrl = Array.from({ length: 70 }, (_, i) => `word${i}`).join(" ");
	const longVersion = {
		...secondVersion,
		nodes: secondVersion.nodes.map((n) =>
			n.id === "fetch" ? { ...n, inputs: { url: longUrl } } : n,
		),
	};
	const saved = await controlPlane.fetch(`/orchestrations/${id}/versions`, {
		method: "POST",
		headers: { "content-type": "application/json", ...actAs("bob") },
		body: JSON.stringify({ base_version: 1, document: longVersion }),
	});
	expect(saved.status).toBe(201);
	await page.goto(`/orchestrations/${id}/versions`);
	await expect(
		page.getByRole("region", { name: "差异" }).locator("ins", { hasText: "word0 word1" }),
	).toBeVisible();

	const wrapped = await page.evaluate(() => {
		const ins = [...document.querySelectorAll("ins")].find((el) =>
			el.textContent?.includes("word0 word1"),
		);
		if (!ins) throw new Error("没有差异文字");
		const walker = document.createTreeWalker(ins, NodeFilter.SHOW_TEXT);
		let node: Text | undefined;
		while (walker.nextNode()) {
			if ((walker.currentNode as Text).data.includes("word0 word1")) {
				node = walker.currentNode as Text;
				break;
			}
		}
		if (!node) throw new Error("没有差异文字");
		const range = document.createRange();
		const tops = [...node.data].map((_, i) => {
			range.setStart(node, i);
			range.setEnd(node, i + 1);
			return Math.round(range.getClientRects()[0]?.top ?? -1);
		});
		let position = 0;
		let split = 0;
		for (const word of node.data.split(" ")) {
			if (new Set(tops.slice(position, position + word.length)).size > 1) split++;
			position += word.length + 1;
		}
		return { lines: new Set(tops).size, split };
	});
	expect(wrapped.lines).toBeGreaterThan(1);
	expect(wrapped.split).toBe(0);
});

/** 画布里所有节点合起来的竖直中心，相对各自画布区域的上沿（1920 宽下两块画布上下分屏，绝对坐标本来就差一截）。 */
async function contentMiddle(page: Page, n: number) {
	const region = pane(page, n);
	const top0 = (await region.boundingBox())?.y ?? 0;
	const boxes = await region
		.locator(".react-flow__node")
		.evaluateAll((els) => els.map((el) => el.getBoundingClientRect()));
	const top = Math.min(...boxes.map((b) => b.top));
	const bottom = Math.max(...boxes.map((b) => b.bottom));
	return (top + bottom) / 2 - top0;
}

/**
 * 两个版本的场景，版本 2 的数据压住不发，调用返回的函数后才到达：先展开画布，版本 1 的画布按还没有差异时的位置
 * 打开，差异出现后画布往下移。
 */
async function openWithLateVersion2(page: Page, controlPlane: TestControlPlane) {
	const id = await createEditorScenario(controlPlane);
	await saveSecondVersion(controlPlane, id, "bob");
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route(`**/api/orchestrations/${id}/versions/2`, async (route) => {
		await held;
		await route.continue();
	});
	await page.goto(`/orchestrations/${id}/versions`);
	await showCanvases(page);
	await expect(pane(page, 1).locator('[data-node-id="fetch"]')).toBeVisible();
	return async () => {
		release();
		await expect(pane(page, 2).locator('[data-node-id="report"]')).toBeVisible();
		await expect(page.getByRole("region", { name: "差异" }).locator("ins").first()).toBeVisible();
	};
}

test("一个版本的数据晚到时，差异面板高度不变、画布不下移，两块画布的内容仍在同一高度", async ({
	page,
	controlPlane,
}) => {
	const arrive = await openWithLateVersion2(page, controlPlane);
	const before = await box(pane(page, 1));
	await arrive();
	// diff 面板固定 600 高：差异晚到只是面板内部的内容变了，画布位置不动。
	expect(Math.abs((await box(pane(page, 1))).y - before.y)).toBeLessThanOrEqual(1);

	// 两个画布一样大，都按最终高度适配过的话，内容的竖直中心在同一高度。
	await expect
		.poll(async () => Math.abs((await contentMiddle(page, 1)) - (await contentMiddle(page, 2))))
		.toBeLessThan(4);
});

test("用户在画布上滚轮缩放过之后，上方差异晚到时视图不变", async ({ page, controlPlane }) => {
	const arrive = await openWithLateVersion2(page, controlPlane);
	const zoom = pane(page, 1).getByText(/^\d+%$/);
	const zoomBefore = await zoom.textContent();
	const canvas = await box(pane(page, 1));
	await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
	await page.mouse.wheel(0, -300);
	await expect(zoom).not.toHaveText(zoomBefore ?? "");
	const zoomed = await zoom.textContent();
	const before = { top: canvas.y, middle: await contentMiddle(page, 1) };

	await arrive();
	const top = (await box(pane(page, 1))).y;
	expect(Math.abs(top - before.top)).toBeLessThanOrEqual(1);
	// 视口没动，缩放比例不变。
	expect(Math.abs((await contentMiddle(page, 1)) - before.middle)).toBeLessThan(2);
	await expect(zoom).toHaveText(zoomed ?? "");
});
