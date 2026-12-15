import type { Page } from "@playwright/test";
import { annotated } from "./annotation-support";
import { nodeCard, zoomOut } from "./editor-support";
import { expect, test } from "./fixtures";
import { createScenario, overlap, publishPackage } from "./support";

// 注释框的标题带在缩小视图时不叠在一起（#337）。
// 标题带写在框外左上方，字号在屏幕上不小于 14px：缩小视图时字在世界坐标里变大、框与框之间却按比例变小，
// 顶边相近的两个框的标题带就会落在同一行上叠在一起，后画的框还会把标题压在别的框的备注图标上。
// 视觉基线 editor-annotations-zoomed-out.png 记的是 40% 那一档；这里逐档量屏幕坐标，任何一档都不许叠。

type Rect = { x: number; y: number; width: number; height: number };

/** 画布上每个注释框：框身、标题带、有没有藏起来、备注卡片的屏幕矩形。 */
async function geometry(page: Page) {
	// 等两帧：缩放只改 CSS 变量和视图变换，标题带的尺寸要等布局效果和 ResizeObserver 量完才摆好。
	await page.evaluate(
		() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
	);
	return page.evaluate(() =>
		[...document.querySelectorAll("[data-annotation]")].map((frame) => {
			const rect = (element: Element): Rect => {
				const box = element.getBoundingClientRect();
				return { x: box.x, y: box.y, width: box.width, height: box.height };
			};
			const band = frame.querySelector("[data-annotation-band]");
			const note = frame.querySelector("[data-annotation-note]");
			return {
				id: frame.getAttribute("data-annotation") ?? "",
				frame: rect(frame),
				band: band ? rect(band) : null,
				hidden: band?.hasAttribute("data-annotation-band-hidden") ?? null,
				note: note ? rect(note) : null,
			};
		}),
	);
}

/** 这一档的标题带：两两不叠，也不压在别的框的备注卡片上；每个都对齐自己的框左边。 */
async function expectBandsApart(page: Page) {
	const boxes = await geometry(page);
	const bands = boxes.flatMap((box) => (box.band ? [{ id: box.id, rect: box.band }] : []));
	expect(bands).toHaveLength(boxes.length);
	for (const [i, left] of bands.entries()) {
		for (const right of bands.slice(i + 1)) {
			expect(overlap(left.rect, right.rect), `${left.id} 和 ${right.id} 的标题带叠在一起`).toBe(
				false,
			);
		}
	}
	for (const box of boxes) {
		if (!box.band) continue;
		// 标题带和自己的框对齐：缩小视图被抬高之后也认得出是谁的标题。
		expect(
			Math.abs(box.band.x - box.frame.x),
			`${box.id} 的标题带没对齐自己的框`,
		).toBeLessThanOrEqual(2);
		for (const other of boxes) {
			if (other.id === box.id || !other.note) continue;
			expect(overlap(box.band, other.note), `${box.id} 的标题带压住 ${other.id} 的备注`).toBe(
				false,
			);
		}
	}
	return boxes;
}

test.describe("编排画布：缩小视图的标题带", () => {
	test.beforeEach(async ({ page, controlPlane }) => {
		await publishPackage(controlPlane);
		// 和视觉基线 editor-annotations-zoomed-out.png 同一份内容：前两个框顶边相近、左右交叠。
		const id = await createScenario(
			controlPlane,
			"带注释框的场景",
			annotated([
				{ id: "annotation_1", title: "派发对账", nodes: ["dispatch", "sub_entry"] },
				{
					id: "annotation_2",
					title: "收尾：通知和对账子流程",
					nodes: ["ping"],
					subflows: ["sub_entry"],
				},
				{
					id: "annotation_3",
					title: "拉取快照",
					note: "先拉取当天的快照，再派发对账",
					nodes: ["entry", "fetch"],
				},
			]),
		);
		await page.goto(`/orchestrations/${id}`);
		await expect(nodeCard(page, "sub_ping")).toBeVisible();
		await expect(page.getByRole("toolbar", { name: "画布工具" })).toBeVisible();
	});

	test("从 100% 缩到 30%，每一档标题带都不叠、不压备注", async ({ page }) => {
		// 改动前：70% 起两个带开始相碰，49% 起相压；这里逐档量，任何一档叠了都算失败。
		await expectBandsApart(page);
		for (let step = 1; step <= 5; step++) {
			await zoomOut(page, 1);
			await expectBandsApart(page);
			// 40% 那一档（视觉基线的档位，第 3 次缩小）：三个标题都还画着，没有因为放不下被藏起来。
			if (step === 3) {
				await expect(page.locator("[data-lod]")).toHaveAttribute("data-lod", "true");
				const boxes = await geometry(page);
				expect(boxes.filter((box) => box.hidden).map((box) => box.id)).toEqual([]);
			}
		}
	});
});
