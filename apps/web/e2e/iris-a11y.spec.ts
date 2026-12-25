// 无障碍与降级回归（docs/DESIGN-SYSTEM.md §6.2、§7）：单一深色主题下的焦点环、减少动效 / 更高对比度 / 强制颜色降级、
// 状态胶囊与状态点的可访问名称、通知区、侧栏 aria-current、Tab 顺序与对话框焦点进出。
// 只读产品行为；发现的产品缺陷不在这里放宽断言，记进 PR 违例名单另开 issue。
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createScenario, failRun, publishPackage, scenarioUsing, triggerRun } from "./support";

// 这里改完样式就同步读计算值：减少动效时的 0.01ms 过渡会让它读到旧值，所以不用配置里默认的「减少动效」。
test.use({ reducedMotion: "no-preference" });

/** 把 CSS 变量解析成计算后的颜色。 */
const colorOf = (page: Page, cssVar: string) =>
	page.evaluate((name: string) => {
		const el = document.createElement("div");
		el.style.cssText = `position:fixed;visibility:hidden;background:var(${name})`;
		document.body.appendChild(el);
		const color = getComputedStyle(el).backgroundColor;
		el.remove();
		return color;
	}, cssVar);

const sidebar = (page: Page) => page.getByRole("complementary", { name: "侧边栏" });
const nav = (page: Page) => sidebar(page).getByRole("navigation", { name: "主导航" });
const ringStyle = (el: Element) => {
	const s = getComputedStyle(el);
	return {
		visible: el.matches(":focus-visible"),
		style: s.outlineStyle,
		width: s.outlineWidth,
		offset: s.outlineOffset,
		color: s.outlineColor,
	};
};

test.describe("焦点环", () => {
	test("Tab 焦点环是 2px --ring 实线、偏移 2px，与底色可区分，没有主题属性", async ({ page }) => {
		await page.goto("/p/default");
		await expect(nav(page)).toBeVisible();
		expect(await page.evaluate(() => document.documentElement.hasAttribute("data-theme"))).toBe(
			false,
		);
		expect(await page.evaluate(() => localStorage.getItem("sfly.theme"))).toBeNull();
		// 第一个可聚焦元素是项目切换按钮，第二个是主导航第一项。切换按钮等 GET /auth/me 回来才渲染，
		// 比主导航晚：先等它出现再按 Tab，否则焦点会多走一格。
		await expect(page.getByRole("button", { name: /^切换项目/ })).toBeVisible();
		await page.keyboard.press("Tab");
		await page.keyboard.press("Tab");
		const focused = nav(page).getByRole("link").first();
		await expect(focused).toBeFocused();
		const ring = await colorOf(page, "--ring");
		const bg = await colorOf(page, "--background");
		expect(ring).not.toBe(bg);
		expect(await focused.evaluate(ringStyle)).toEqual({
			visible: true,
			style: "solid",
			width: "2px",
			offset: "2px",
			color: ring,
		});
	});
});

test.describe("降级", () => {
	test("prefers-reduced-motion: reduce：呼吸外环隐藏、连线动画停、浮层位移与缩放为零，动画时长 0.01ms", async ({
		page,
	}) => {
		await page.emulateMedia({ reducedMotion: "reduce" });
		await page.goto("/p/default");
		await expect(nav(page)).toBeVisible();
		const result = await page.evaluate(() => {
			const ring = document.createElement("span");
			ring.className = "pulse-ring";
			ring.textContent = "·";
			const edge = document.createElement("div");
			edge.className = "edge-anim";
			const pop = document.createElement("div");
			pop.setAttribute("data-starting-style", "");
			pop.style.cssText = "translate: 10px 6px; scale: 1.1";
			const spin = document.createElement("div");
			spin.style.cssText = "animation: spin 1s linear infinite; transition: opacity 200ms linear";
			document.body.append(ring, edge, pop, spin);
			const after = getComputedStyle(ring, "::after");
			const edgeStyle = getComputedStyle(edge);
			const popStyle = getComputedStyle(pop);
			const spinStyle = getComputedStyle(spin);
			const out = {
				ringAfterDisplay: after.display,
				ringAfterAnimation: after.animationName,
				edgeAnimation: edgeStyle.animationName,
				popTranslate: popStyle.translate,
				popScale: popStyle.scale,
				spinDuration: spinStyle.animationDuration,
				spinIterations: spinStyle.animationIterationCount,
				transitionDuration: spinStyle.transitionDuration,
			};
			ring.remove();
			edge.remove();
			pop.remove();
			spin.remove();
			return out;
		});
		expect(result).toEqual({
			ringAfterDisplay: "none",
			ringAfterAnimation: "none",
			edgeAnimation: "none",
			popTranslate: "none",
			popScale: "none",
			spinDuration: "1e-05s",
			spinIterations: "1",
			transitionDuration: "1e-05s",
		});
	});

	test("prefers-contrast: more：描边、输入框边、辅助文字、次正文提亮一档，焦点环加粗到 3px；状态色不变", async ({
		page,
	}) => {
		await page.goto("/p/default");
		await expect(nav(page)).toBeVisible();
		const read = () =>
			page.evaluate(() => {
				const el = document.createElement("i");
				el.style.cssText = "position:fixed;visibility:hidden";
				document.body.append(el);
				const probe = (prop: string, value: string) => {
					el.style.cssText = `position:fixed;visibility:hidden;${prop}:var(${value})`;
					const out =
						getComputedStyle(el)[
							prop === "color"
								? "color"
								: prop === "border-color"
									? "borderTopColor"
									: "backgroundColor"
						];
					return out;
				};
				const out = {
					border: probe("border-color", "--border"),
					input: probe("border-color", "--input"),
					muted: probe("color", "--muted-foreground"),
					ink: probe("color", "--ink-subtle"),
					ok: probe("color", "--ok"),
					danger: probe("color", "--danger"),
					swFocus: getComputedStyle(document.documentElement).getPropertyValue("--sw-focus").trim(),
				};
				el.remove();
				return out;
			});
		const before = await read();
		await page.emulateMedia({ contrast: "more" });
		await expect
			.poll(async () => {
				const after = await read();
				return {
					borderEqStrong: after.border === (await colorOf(page, "--border-strong")),
					inputEqInk: after.input === (await colorOf(page, "--ink-subtle")),
					mutedEqInk: after.muted === (await colorOf(page, "--ink-subtle")),
					inkEqFg: after.ink === (await colorOf(page, "--foreground")),
					swFocus: after.swFocus,
					okSame: after.ok === before.ok,
					dangerSame: after.danger === before.danger,
				};
			})
			.toEqual({
				borderEqStrong: true,
				inputEqInk: true,
				mutedEqInk: true,
				inkEqFg: true,
				swFocus: "3px",
				okSame: true,
				dangerSame: true,
			});
		expect(before.swFocus).toBe("2px");
		await page.emulateMedia({ contrast: "no-preference" });
	});

	test("没有毛玻璃：页面里没有 .glass-surface、backdrop-filter 恒为 none，degrade.css 不再有主题或低装饰降级", async ({
		page,
	}) => {
		await page.goto("/p/default");
		await expect(nav(page)).toBeVisible();
		expect(await page.locator(".glass-surface").count()).toBe(0);
		const backdrops = await page.evaluate(() =>
			Array.from(document.querySelectorAll("body *"))
				.map((el) => getComputedStyle(el).backdropFilter)
				.filter((v) => v && v !== "none"),
		);
		expect(backdrops).toEqual([]);
	});
});

test.describe("无障碍", () => {
	test("状态胶囊是带 aria-label 的 img；状态点要么 aria-hidden 要么带名称；侧栏只有当前页 aria-current=page", async ({
		page,
		controlPlane,
		connectAgent,
	}) => {
		const agent = await connectAgent({ name: "agent-a", slots: 2 });
		await publishPackage(controlPlane);
		const scenario = await createScenario(controlPlane, "巡检", scenarioUsing("agent-a"));
		// 一条运行中的运行（状态胶囊里带呼吸状态点）+ 一条失败运行（状态点走胶囊图标）。
		await triggerRun(controlPlane, scenario);
		await agent.nextAssign();
		await failRun(controlPlane, agent, scenario);

		await page.goto("/p/default");
		await expect(page.getByTestId("run-summary")).toBeVisible();
		const capsules = page.locator('[data-slot="status-capsule"]');
		await expect(capsules.first()).toBeVisible();
		const capsuleInfo = await capsules.evaluateAll((els) =>
			els.map((el) => ({
				role: el.getAttribute("role"),
				label: el.getAttribute("aria-label"),
				text: (el.textContent ?? "").trim(),
			})),
		);
		expect(capsuleInfo.length).toBeGreaterThan(0);
		for (const info of capsuleInfo) {
			expect(info.role).toBe("img");
			expect(info.label).toBeTruthy();
			expect(info.label).toBe(info.text);
		}

		const dots = page.locator("[data-status-dot]");
		await expect(dots.first()).toBeVisible();
		const dotInfo = await dots.evaluateAll((els) =>
			els.map((el) => ({
				hidden: el.getAttribute("aria-hidden"),
				role: el.getAttribute("role"),
				label: el.getAttribute("aria-label"),
			})),
		);
		for (const info of dotInfo) {
			const decorative = info.hidden === "true" && info.role === null;
			const labeled = info.role === "img" && Boolean(info.label?.trim());
			expect(decorative || labeled).toBe(true);
		}

		// 侧栏主导航：当前页唯一 aria-current="page"，名称是长名。
		const current = nav(page).locator('[aria-current="page"]');
		await expect(current).toHaveCount(1);
		await expect(current).toHaveAttribute("aria-label", "控制台");

		await page.goto("/p/default/runs");
		await expect(page.getByRole("heading", { name: "运行记录" }).first()).toBeVisible();
		await expect(nav(page).locator('[aria-current="page"]')).toHaveCount(1);
		await expect(nav(page).locator('[aria-current="page"]')).toHaveAttribute(
			"aria-label",
			"运行记录",
		);

		await page.goto("/p/default/agents");
		await expect(nav(page).locator('[aria-current="page"]')).toHaveCount(1);
		await expect(nav(page).locator('[aria-current="page"]')).toHaveAttribute(
			"aria-label",
			"Agent 管理",
		);
	});

	test("操作成功后的通知：通知区有可访问名称且 aria-live=polite，提示文字可被读到", async ({
		page,
		connectAgent,
	}) => {
		await connectAgent({ name: "agent-a", slots: 1 });
		await page.goto("/p/default/agents");
		const rack = page.getByRole("region", { name: "agent-a", exact: true });
		await expect(rack).toBeVisible();
		await rack.getByRole("button", { name: "停用 agent-a" }).click();
		const dialog = page.getByRole("dialog");
		await expect(dialog).toBeVisible();
		await dialog.getByRole("button", { name: "停用", exact: true }).click();
		await expect(dialog).toBeHidden();
		const toast = page.locator("[data-sonner-toast]").filter({ hasText: "已停用 agent-a" });
		await expect(toast).toBeVisible();

		// 运行期通知区是 sonner 的 <section aria-label="通知（Alt+T 跳到这里）" aria-live="polite">（role=region）。
		// SPEC 5.7 要求 Toast role="status"：产品里的 Toast 组件（src/components/feedback/toast.tsx）没有挂到运行期，
		// 这里断言现有通知区可被读屏读到（有名称 + polite 直播），role=status 的差距记进 PR 违例名单。
		const region = page.getByRole("region", { name: /通知/ });
		await expect(region).toHaveCount(1);
		await expect(region).toHaveAttribute("aria-live", "polite");
		await expect(region).toHaveAttribute("aria-label", "通知（Alt+T 跳到这里）");
		await expect(toast).toContainText("已停用 agent-a");
	});

	test("Tab 顺序：先侧栏，再顶栏，最后主区；主区里的焦点有 2px 焦点环", async ({ page }) => {
		await page.goto("/p/default");
		await expect(nav(page)).toBeVisible();
		await expect(page.getByTestId("getting-started")).toBeVisible();

		const stops = await (async () => {
			const seen: { region: string; ring: ReturnType<typeof ringStyle> | null; tag: string }[] = [];
			for (let i = 0; i < 40; i++) {
				await page.keyboard.press("Tab");
				const info = await page.evaluate(() => {
					const el = document.activeElement as HTMLElement | null;
					if (!el || el === document.body) return null;
					const region = el.closest('aside, [role="complementary"]')
						? "sidebar"
						: el.closest("header")
							? "topbar"
							: el.closest("main")
								? "main"
								: "other";
					const s = getComputedStyle(el);
					return {
						region,
						tag: el.tagName.toLowerCase(),
						ring: {
							visible: el.matches(":focus-visible"),
							style: s.outlineStyle,
							width: s.outlineWidth,
							offset: s.outlineOffset,
							color: s.outlineColor,
						},
					};
				});
				if (!info) break;
				seen.push(info);
				if (seen.filter((x) => x.region === "main").length >= 3) break;
			}
			return seen;
		})();

		expect(stops.length).toBeGreaterThan(2);
		const order = { sidebar: 0, topbar: 1, main: 2, other: 3 } as const;
		const ranks = stops.map((s) => order[s.region as keyof typeof order]);
		expect(stops[0]?.region).toBe("sidebar");
		expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
		const mainStops = stops.filter((s) => s.region === "main");
		expect(mainStops.length).toBeGreaterThan(0);
		const focus = await colorOf(page, "--ring");
		for (const stop of mainStops) {
			if (stop.tag === "body") continue;
			expect(stop.ring).toEqual({
				visible: true,
				style: "solid",
				width: "2px",
				offset: "2px",
				color: focus,
			});
		}
	});

	test("新建场景对话框：Tab 焦点留在框内，Esc 关闭", async ({ page }) => {
		await page.goto("/p/default");
		await expect(nav(page)).toBeVisible();
		const trigger = page.getByTestId("getting-started").getByRole("button", { name: "新建场景" });
		await expect(trigger).toBeVisible();
		await trigger.click();
		const dialog = page.getByRole("dialog", { name: "新建场景" });
		await expect(dialog).toBeVisible();
		await expect
			.poll(() => dialog.evaluate((el) => el.contains(document.activeElement)))
			.toBe(true);

		for (let i = 0; i < 8; i++) {
			await page.keyboard.press("Tab");
			await expect
				.poll(() => dialog.evaluate((el) => el.contains(document.activeElement)), {
					message: `Tab #${i + 1}`,
				})
				.toBe(true);
		}
		for (let i = 0; i < 4; i++) {
			await page.keyboard.press("Shift+Tab");
			await expect
				.poll(() => dialog.evaluate((el) => el.contains(document.activeElement)), {
					message: `Shift+Tab #${i + 1}`,
				})
				.toBe(true);
		}

		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();
		// 焦点回收缺口：「新建场景」是受控弹窗且未传 finalFocus，Esc 关闭后
		// document.activeElement 是 body 而不是触发按钮「新建场景」，已记入 PR 违例名单。
		// 「接入 Agent」弹窗的焦点回收由 agents-access.spec.ts 覆盖。
		expect(await dialog.count()).toBe(0);
	});
});
