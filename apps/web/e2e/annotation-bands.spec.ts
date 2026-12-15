import type { Page } from "@playwright/test";
import { annotated, annotationBand } from "./annotation-support";
import { nodeCard, zoomOut } from "./editor-support";
import { expect, test } from "./fixtures";
import { box, createScenario, overlap, publishPackage } from "./support";

// 注释框的标题带在缩小视图时不叠在一起（#337）。
// 标题带写在框外左上方，字号在屏幕上不小于 14px：缩小视图时字在世界坐标里变大、框与框之间却按比例变小，
// 顶边相近的两个框的标题带就会落在同一行上叠在一起，后画的框还会把标题压在别的框的备注图标上。
// 视觉基线 editor-annotations-zoomed-out.png 记的是 40% 那一档；这里逐档量屏幕坐标，任何一档都不许叠。

type Rect = { x: number; y: number; width: number; height: number };

/** 画布上每个注释框：框身、标题带（含读屏用的标签）、备注卡片的屏幕矩形。 */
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
				label: band?.getAttribute("aria-label") ?? null,
				note: note ? rect(note) : null,
			};
		}),
	);
}

/**
 * 每个标题带中间那一点最上层就是它自己：没被画在上层的东西（节点卡片、子流程标题）盖住，点得到。
 * 标题带是选中注释框的唯一手柄，被盖住就选不中了。
 */
async function expectBandsReachable(page: Page) {
	const boxes = await geometry(page);
	const expected = boxes.flatMap((box) =>
		box.band && box.label
			? [
					{
						label: box.label,
						at: {
							x: box.band.x + box.band.width / 2,
							y: box.band.y + box.band.height / 2,
						},
					},
				]
			: [],
	);
	const hits = await page.evaluate(
		(points) =>
			points.map(({ x, y }) => {
				const element = document.elementFromPoint(x, y);
				const band = element?.closest("[data-annotation-band]");
				return (
					band?.getAttribute("aria-label") ??
					element?.closest("[data-node-id]")?.getAttribute("data-node-id") ??
					element?.tagName ??
					null
				);
			}),
		expected.map(({ at }) => at),
	);
	expect(hits).toEqual(expected.map(({ label }) => label));
}

/** 画布上的节点卡片：屏幕矩形。 */
async function nodeCards(page: Page) {
	return page.evaluate(() =>
		[...document.querySelectorAll("[data-node-id]")].map((card) => {
			const box = card.getBoundingClientRect();
			return {
				id: card.getAttribute("data-node-id") ?? "",
				x: box.x,
				y: box.y,
				width: box.width,
				height: box.height,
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

	test("从 100% 缩到 30%，每一档标题带都不叠、不压备注、点得到", async ({ page }) => {
		// 改动前：70% 起两个带开始相碰，49% 起相压；这里逐档量，任何一档叠了都算失败。
		await expectBandsApart(page);
		await expectBandsReachable(page);
		for (let step = 1; step <= 5; step++) {
			await zoomOut(page, 1);
			await expectBandsApart(page);
			// 标题带没有被别的画在上层的东西盖住（比如抬起来钻进节点卡片底下），每一档都点得到。
			await expectBandsReachable(page);
			if (step === 3) {
				// 40% 那一档（视觉基线的档位）：三个标题都还画着，也没有因为放不下被藏起来。
				await expect(page.locator("[data-lod]")).toHaveAttribute("data-lod", "true");
				const boxes = await geometry(page);
				expect(boxes.map((box) => box.label)).toHaveLength(3);
			}
		}
	});

	test("框顶上方紧挨着节点卡片时，抬上去的标题带不被卡片盖住，也点得到", async ({
		page,
		controlPlane,
	}) => {
		// 两个注释框范围完全相同：后添加的标题带要往上抬，免得和先画的叠在一起。上面一排节点卡片正好横在
		// 抬起来的那一行上——注释框画在节点下面，带落进卡片里就既看不见也点不到（#1304 的 CI 就是这么红的）。
		const id = await createScenario(
			controlPlane,
			"两个框共用一个子流程",
			annotated([
				{ id: "annotation_1", title: "对账子流程", subflows: ["sub_entry"] },
				{ id: "annotation_2", title: "同一个子流程", subflows: ["sub_entry"] },
			]),
		);
		await page.goto(`/orchestrations/${id}`);
		await expect(nodeCard(page, "sub_ping")).toBeVisible();
		await expect(page.getByRole("toolbar", { name: "画布工具" })).toBeVisible();

		await expectBandsApart(page);
		const boxes = await geometry(page);
		// 后添加的那个抬到了前一个上方：确实是「抬上去的带」。
		const [first, second] = boxes;
		expect(first?.band && second?.band).toBeTruthy();
		expect(second?.band?.y).toBeLessThan(first?.band?.y ?? 0);

		// 上面那排卡片和这条带在水平方向上是交错的：没有避让的话，带就会落在卡片里。
		const cards = await nodeCards(page);
		const overlapping = cards.filter(
			(card) =>
				second?.band &&
				card.x < second.band.x + second.band.width &&
				second.band.x < card.x + card.width,
		);
		expect(overlapping.length).toBeGreaterThan(0);
		for (const card of overlapping) {
			if (!second?.band) continue;
			expect(overlap(second.band, card), `标题带落到节点卡片 ${card.id} 底下`).toBe(false);
		}

		// 看得见、点得到：带中间那一点最上层是它自己，点下去就选中这个注释框。
		await expectBandsReachable(page);
		const band = await box(annotationBand(page, "同一个子流程"));
		await page.mouse.click(band.x + 8, band.y + band.height / 2);
		await expect(annotationBand(page, "同一个子流程")).toHaveAttribute("aria-pressed", "true");
	});
});
