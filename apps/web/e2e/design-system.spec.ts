import type { Locator, Page } from "@playwright/test";
import { openEditor } from "./editor-support";
import { expect, test } from "./fixtures";
import { openFailedOverview } from "./monitor-failure-scenario";
import { openMonitor, runningScenario } from "./monitor-scenario";
import { PARAM_SCENARIO } from "./run-drawer-scenario";
import { createScenario, publishPackage } from "./support";
import { twoVersions } from "./versions-support";
import { seedWall } from "./wall-support";

// 这里要看动效本身（脉冲、连线流动、过渡），不用配置里默认的「减少动效」。
test.use({ reducedMotion: "no-preference" });

// 单一深色主题的 --ring（#9AA7FF）：焦点环色（docs/DESIGN-SYSTEM.md §2.3）
const RING = "rgb(154, 167, 255)";

const pulses = (page: Page) =>
	page.evaluate(
		() =>
			document
				.getAnimations()
				.filter((a) => a instanceof CSSAnimation && a.animationName === "status-pulse").length,
	);

test("状态形状每种状态一个，默认静止；强制颜色模式下用系统文字色照样画出来", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { failed } = await seedWall({ page, controlPlane, connectAgent, clock });
	await page.goto("/p/default");
	const table = page.getByTestId("run-summary");
	const running = table.locator('[data-status-dot="running"]').first();
	await expect(running).toBeVisible();
	const outline = (dot: Locator) =>
		dot.locator("svg").evaluate((svg) => svg.innerHTML.replaceAll(/\s+/g, ""));
	const runningOutline = await outline(running);
	// 每个正在运行的运行只在最近运行表的状态胶囊上脉冲一处。
	expect(await pulses(page)).toBe(2);

	await page.emulateMedia({ forcedColors: "active" });
	const current = page.getByRole("navigation", { name: "主导航" }).locator('[aria-current="page"]');
	await expect(current).toHaveCSS("outline-style", "solid");

	// 失败的运行：运行监控概览的失败区域里，失败节点前的菱形用 StatusDot 的 danger 形状，和运行中的圆点不一样。
	await openFailedOverview(page, clock, failed);
	const diamond = page.getByTestId("failure-area").locator('[data-status-dot="danger"]').first();
	await expect(diamond).toBeVisible();
	expect(await outline(diamond)).not.toBe(runningOutline);

	const forced = await diamond.locator("svg").evaluate((svg) => {
		const style = getComputedStyle(svg);
		return { fill: style.fill, color: style.color };
	});
	expect(forced.fill).toBe(forced.color);
	expect(forced.color).not.toBe("rgba(0, 0, 0, 0)");
});

test("执行中的脉冲只动 scale 与 opacity，后出现的脉冲与已有的同一相位；减少动效时不脉冲", async ({
	page,
}) => {
	await page.goto("/agents");
	await expect(page.getByRole("heading", { name: "Agent 管理" })).toBeVisible();
	const addPulse = () =>
		page.evaluate(() => {
			const el = document.createElement("i");
			el.className = "pulse-ring inline-block size-2 rounded-full text-running";
			el.dataset.testPulse = "";
			document.body.append(el);
		});
	await addPulse();
	// biome-ignore lint/plugin/e2e-fixed-wait: 脉冲的相位只取决于出现的时刻：第二个要晚一段时间出现，才分得出有没有对齐到同一节拍，时间流逝本身就是前提
	await page.waitForTimeout(700);
	await addPulse();
	await expect.poll(() => pulses(page)).toBe(2);
	const phases = () =>
		page.evaluate(() =>
			document
				.getAnimations()
				.filter(
					(a): a is CSSAnimation => a instanceof CSSAnimation && a.animationName === "status-pulse",
				)
				.map((a) => Math.round(Number(a.currentTime) % 2000)),
		);
	await expect.poll(async () => new Set(await phases()).size).toBe(1);
	const properties = await page.evaluate(() => {
		const pulse = document
			.getAnimations()
			.find((a) => a instanceof CSSAnimation && a.animationName === "status-pulse");
		const keyframes = (pulse?.effect as KeyframeEffect).getKeyframes();
		return [...new Set(keyframes.flatMap((k) => Object.keys(k)))]
			.filter((p) => !["offset", "computedOffset", "easing", "composite"].includes(p))
			.sort();
	});
	expect(properties).toEqual(["opacity", "scale"]);

	await page.emulateMedia({ reducedMotion: "reduce" });
	await expect.poll(() => pulses(page)).toBe(0);
});

test("运行监控：每个执行中的节点只在时间线上的段尾脉冲一处，加顶栏运行状态这一处整体脉冲，所有脉冲同一相位", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	// 节点行里的脉冲头（链汇总行里还有一份静止的，不脉冲）。
	const heads = page
		.getByRole("region", { name: "链路时间线" })
		.locator("[data-node-row] [data-pulse-head]");
	await expect(heads.first()).toBeVisible();
	const count = await heads.count();
	const owners = () =>
		page.evaluate(() =>
			document
				.getAnimations()
				.filter(
					(a): a is CSSAnimation => a instanceof CSSAnimation && a.animationName === "status-pulse",
				)
				.map((a) => {
					const effect = a.effect as KeyframeEffect;
					const target = effect.target instanceof HTMLElement ? effect.target : null;
					return {
						head: !!target && "pulseHead" in target.dataset,
						dot: !!target && "statusDot" in target.dataset,
						inRow: !!target?.closest("[data-node-row]"),
						inTopBar: !!target?.closest("header"),
						phase: Math.round(Number(a.currentTime) % 2000),
					};
				}),
		);
	await expect.poll(async () => (await owners()).length).toBe(count + 1);
	const all = await owners();
	expect(all.filter((o) => o.head && o.inRow)).toHaveLength(count);
	// 其余只有顶栏的运行状态标签：状态点（时间线行标签、链路标签、切换运行按钮）默认静止。
	expect(all.filter((o) => !o.head)).toEqual([
		expect.objectContaining({ dot: true, inTopBar: true }),
	]);
	await expect.poll(async () => new Set((await owners()).map((o) => o.phase)).size).toBe(1);
});

test("暂停动效是全站的：命令面板里切换，控制台与列表页的脉冲停下、骨架屏不再呼吸、加载图标放慢，刷新后仍然暂停", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	await runningScenario(controlPlane, connectAgent, clock);
	await page.goto("/p/default");
	await expect(page.getByRole("heading", { name: "工作台", exact: true })).toBeVisible();
	const running = page.getByTestId("run-summary").getByText("运行中").first();
	await expect(running).toBeVisible();
	await expect.poll(() => pulses(page)).toBeGreaterThan(0);
	const html = page.locator("html");
	await expect(html).not.toHaveAttribute("data-motion", "paused");

	const toggle = async (name: string) => {
		await page.keyboard.press("Control+k");
		await expect(page.getByRole("combobox", { name: "命令" })).toBeFocused();
		await page.keyboard.type("动效");
		await page.getByRole("option", { name }).click();
	};
	await toggle("暂停动效");
	await expect(html).toHaveAttribute("data-motion", "paused");
	await expect.poll(() => pulses(page)).toBe(0);
	const motion = () =>
		page.evaluate(() => {
			const spin = document.createElement("i");
			spin.className = "animate-spin";
			const skeleton = document.createElement("i");
			skeleton.className = "animate-pulse";
			document.body.append(spin, skeleton);
			const result = {
				spin: getComputedStyle(spin).animationDuration,
				skeleton: getComputedStyle(skeleton).animationName,
			};
			spin.remove();
			skeleton.remove();
			return result;
		});
	expect(await motion()).toEqual({ spin: "3s", skeleton: "none" });

	await page.goto("/runs");
	await expect(page.getByRole("heading", { name: "运行记录" })).toBeVisible();
	await expect(html).toHaveAttribute("data-motion", "paused");
	await expect.poll(() => pulses(page)).toBe(0);

	await toggle("恢复动效");
	await expect(html).not.toHaveAttribute("data-motion", "paused");
	await expect.poll(() => pulses(page)).toBeGreaterThan(0);
	expect(await motion()).toEqual({ spin: "1s", skeleton: "pulse" });
});

test("减少动效：所有动画与过渡压到 0.01ms（SPEC.md 的 6.3），脉冲、加载与骨架屏都停下", async ({
	page,
}) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto("/agents");
	await expect(page.getByRole("heading", { name: "Agent 管理" })).toBeVisible();

	await page.keyboard.press("Control+k");
	const palette = page.getByRole("dialog");
	await expect(palette).toBeVisible();
	expect(await palette.evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
	await page.keyboard.press("Escape");
	await expect(palette).toBeHidden();

	const motion = await page.evaluate(() => {
		const spin = document.createElement("i");
		spin.className = "animate-spin";
		const skeleton = document.createElement("i");
		skeleton.className = "animate-pulse";
		document.body.append(spin, skeleton);
		const result = {
			spin: getComputedStyle(spin).animationDuration,
			skeleton: getComputedStyle(skeleton).animationDuration,
			skeletonIterations: getComputedStyle(skeleton).animationIterationCount,
		};
		spin.remove();
		skeleton.remove();
		return result;
	});
	expect(motion).toEqual({
		spin: "1e-05s",
		skeleton: "1e-05s",
		skeletonIterations: "1",
	});

	await page.goto("/orchestrations");
	await expect(page.getByRole("button", { name: "新建场景" }).first()).toHaveCSS(
		"transition-duration",
		"1e-05s",
	);
});

test("小标题用 caption 档的 500 字重（Noto Sans SC Medium）：快捷键分组、画布子流程名、版本差异小标题", async ({
	page,
	controlPlane,
	clock,
}) => {
	const id = await twoVersions(controlPlane, clock);
	await page.goto(`/orchestrations/${id}/versions`);
	await expect(page.getByRole("region", { name: "差异" })).toBeVisible();
	// 04-G 的版本差异面板标题是 h2（text-lead，16/24 500）。
	await expect(
		page.getByRole("region", { name: "差异" }).getByRole("heading", { level: 2 }),
	).toHaveCSS("font-weight", "500");

	await openEditor(page, id, "report");
	const region = page.getByRole("region", { name: "子流程 sub_entry" });
	await expect(region.getByText("sub_entry", { exact: true })).toHaveCSS("font-weight", "500");

	await page.keyboard.press("?");
	await expect(
		page.getByRole("dialog", { name: "快捷键" }).getByRole("heading", { level: 4 }).first(),
	).toHaveCSS("font-weight", "500");
});

test("键盘焦点环一出现就是焦点色，不随颜色过渡先变", async ({ page }) => {
	await page.goto("/orchestrations");
	const button = page.getByRole("button", { name: "新建场景" }).first();
	await expect(button).toBeVisible();
	const color = await button.evaluate((el) => {
		(el as HTMLElement).focus({ focusVisible: true } as FocusOptions);
		return getComputedStyle(el).outlineColor;
	});
	expect(color).toBe(RING);
	await expect(button).toHaveCSS("outline-style", "solid");
});

test("开关打开用主色；输入框在强制颜色模式下聚焦时有轮廓", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await connectAgent({ name: "agent-a" });
	await publishPackage(controlPlane);
	await createScenario(controlPlane, "巡检", PARAM_SCENARIO);
	await page.goto("/orchestrations");
	await page.getByRole("article", { name: "巡检" }).getByRole("button", { name: "运行" }).click();
	const drawer = page.getByRole("dialog", { name: "运行 · 巡检" });
	const dryRun = drawer.getByRole("switch", { name: "dry_run" });
	await dryRun.click();
	await expect(dryRun).toBeChecked();
	const selected = await page.evaluate(() =>
		getComputedStyle(document.documentElement).getPropertyValue("--primary").trim(),
	);
	// 开关打开用主色（--primary #7c8cff），Vite 构建产物里的 token 值是原样的小写十六进制
	expect(selected.toLowerCase()).toBe("#7c8cff");
	await expect(dryRun).toHaveCSS("background-color", "rgb(124, 140, 255)");

	await page.emulateMedia({ forcedColors: "active" });
	const host = drawer.getByLabel("host");
	await expect(host).toHaveCSS("outline-style", "none");
	await host.focus();
	await expect(host).toHaveCSS("outline-style", "solid");
});

test("等宽字的中文回退到黑体、关闭编程连字；字号随浏览器的默认字号放大", async ({ page }) => {
	await page.goto("/docs/sdk-reference");
	const code = page.locator("article code").first();
	await expect(code).toBeVisible();
	const font = await code.evaluate((el) => {
		const style = getComputedStyle(el);
		return {
			family: style.fontFamily,
			ligatures: style.fontVariantLigatures,
			features: style.fontFeatureSettings,
		};
	});
	expect(font.family).toMatch(/^"?Geist Mono"?.*Noto Sans SC.*monospace$/);
	expect(font.ligatures === "none" || /"calt" 0/.test(font.features)).toBe(true);

	expect(await page.evaluate(() => getComputedStyle(document.body).lineHeight)).toBe("20px");
	await page.evaluate(() => {
		document.documentElement.style.fontSize = "20px";
	});
	expect(await page.evaluate(() => getComputedStyle(document.body).fontSize)).toBe("17.5px");
});
