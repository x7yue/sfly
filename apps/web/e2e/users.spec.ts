import type { Page } from "@playwright/test";
import { signInAs } from "./agent-admin-support";
import { expect, test } from "./fixtures";

// 账号菜单里的「用户」页（#1090）：平台管理员列用户、建用户、停用和恢复、重置密码。入口和页面只给平台管理员，接口同样只认平台管理员的登录。
// 密码不进地址、日志、浏览器存储和错误文字；失败时页面不回显密码。

const accountMenu = (page: Page, name: string) =>
	page.getByRole("complementary", { name: "侧边栏" }).getByRole("button", { name });

/** 登录接口：用来核对密码真的建好、改好了（不带浏览器的 Cookie）。 */
async function loginStatus(
	controlPlane: { fetch(path: string, init?: RequestInit): Promise<Response> },
	loginName: string,
	password: string,
): Promise<number> {
	const response = await controlPlane.fetch("/auth/login", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ login_name: loginName, password }),
	});
	return response.status;
}

/**
 * 页面里共享的 TanStack Query 缓存（QueryClient）里所有 mutation 的内容（JSON）：从 React 的根 fiber 一路找到
 * QueryClientProvider 的 `client`。清输入框清不掉的东西（比如把密码当 `mutate` 的参数时，它在 MutationCache 的 state 里）
 * 在这里看得到；`count` 是缓存里 mutation 的个数（用来确认这个探针真的看得见 mutation，不是空查）。
 */
async function mutationCacheDump(page: Page): Promise<{ count: number; text: string }> {
	return page.evaluate(() => {
		const root = document.getElementById("app") as unknown as Record<string, unknown> | null;
		const key = Object.keys(root ?? {}).find((k) => k.startsWith("__reactContainer$"));
		type Fiber = {
			child: Fiber | null;
			sibling: Fiber | null;
			memoizedProps?: { client?: unknown };
		};
		type Client = { getMutationCache(): { getAll(): Array<{ state: unknown; options: unknown }> } };
		const hit: { client?: Client } = {};
		const walk = (fiber: Fiber | null) => {
			for (let f = fiber; f && !hit.client; f = f.sibling) {
				const client = f.memoizedProps?.client as Client | undefined;
				if (client && typeof client.getMutationCache === "function") hit.client = client;
				walk(f.child);
			}
		};
		walk(((root as Record<string, unknown>)[key as string] as Fiber) ?? null);
		if (!hit.client) throw new Error("找不到 QueryClient");
		const all = hit.client.getMutationCache().getAll();
		return {
			count: all.length,
			text: JSON.stringify(
				all.map((m) => ({ state: m.state, options: Object.keys(m.options as object) })),
			),
		};
	});
}

async function fillNewUser(
	page: Page,
	user: { login: string; name: string; password: string; again?: string },
) {
	const dialog = page.getByRole("dialog", { name: "建用户" });
	await dialog.getByLabel("登录名").fill(user.login);
	await dialog.getByLabel("显示名").fill(user.name);
	await dialog.getByLabel(/^初始密码/).fill(user.password);
	await dialog.getByLabel(/^再输入一遍初始密码/).fill(user.again ?? user.password);
	return dialog;
}

test("平台管理员：账号菜单进用户页，建用户、停用、恢复、重置密码，密码不进地址和浏览器存储", async ({
	page,
	controlPlane,
}) => {
	const password = "first-password-1";
	const reset = "second-password-2";
	await page.goto("/");
	await accountMenu(page, "tester").click();
	await page.getByRole("menuitem", { name: "用户", exact: true }).click();
	await expect(page).toHaveURL(/\/admin\/users$/);
	const table = page.getByRole("table", { name: "用户" });
	await expect(table.locator('[data-user="tester"]')).toContainText("平台管理员");

	// 建用户：提交前先在页面上查（登录名写法、密码长度、两遍一致）。
	await page.getByRole("button", { name: "建用户" }).click();
	let dialog = await fillNewUser(page, {
		login: "Bad-Name",
		name: "小王",
		password: "short",
		again: "different",
	});
	await dialog.getByRole("button", { name: "建用户" }).click();
	await expect(dialog.getByLabel("登录名")).toBeFocused();
	await expect(dialog.getByText("登录名只能用小写字母、数字和下划线")).toBeVisible();
	await expect(dialog.getByText("密码至少 8 个字符")).toBeVisible();
	await expect(dialog.getByText("两次输入的密码不一致")).toBeVisible();
	// 勾「平台管理员」时写明它能做什么；默认不勾。
	await expect(dialog.getByRole("checkbox", { name: /平台管理员/ })).not.toBeChecked();
	await expect(dialog.getByText("能建、停用用户和重置密码")).toBeVisible();

	await dialog.getByLabel("登录名").fill("xiaowang");
	await dialog.getByLabel(/^初始密码/).fill(password);
	await dialog.getByLabel(/^再输入一遍初始密码/).fill(password);
	await dialog.getByRole("button", { name: "建用户" }).click();
	await expect(dialog).toBeHidden();
	await expect(table.locator('[data-user="xiaowang"]')).toContainText("普通用户");
	await expect(table.locator('[data-user="xiaowang"]')).toContainText("正常");
	// 建好之后提示去项目设置里加进项目，带链接。
	const created = page.locator('[data-slot="user-created"]');
	await expect(created).toContainText("去项目设置里把他加进项目");
	await expect(created.getByRole("link")).toHaveAttribute("href", /\/p\/[^/]+\/settings$/);
	expect(await loginStatus(controlPlane, "xiaowang", password)).toBe(200);

	// 重置密码：输两遍；之后旧密码不能登录、新的可以。
	await table.locator('[data-user="xiaowang"]').getByRole("button", { name: "重置密码" }).click();
	dialog = page.getByRole("dialog", { name: /重置 .* 的密码/ });
	await dialog.getByLabel(/^新密码/).fill(reset);
	await dialog.getByLabel(/^再输入一遍新密码/).fill("not-the-same-1");
	await dialog.getByRole("button", { name: "重置密码" }).click();
	await expect(dialog.getByText("两次输入的密码不一致")).toBeVisible();
	await dialog.getByLabel(/^再输入一遍新密码/).fill(reset);
	await dialog.getByRole("button", { name: "重置密码" }).click();
	await expect(dialog).toBeHidden();
	expect(await loginStatus(controlPlane, "xiaowang", password)).toBe(401);
	expect(await loginStatus(controlPlane, "xiaowang", reset)).toBe(200);

	// 停用要确认：确认之后登不上，列表里写已停用；恢复之后又能登录。
	await table.locator('[data-user="xiaowang"]').getByRole("button", { name: "停用" }).click();
	dialog = page.getByRole("dialog", { name: /停用 .*？/ });
	await dialog.getByRole("button", { name: "取消" }).click();
	await expect(table.locator('[data-user="xiaowang"]')).toContainText("正常");
	await table.locator('[data-user="xiaowang"]').getByRole("button", { name: "停用" }).click();
	await page
		.getByRole("dialog", { name: /停用 .*？/ })
		.getByRole("button", { name: "停用" })
		.click();
	await expect(table.locator('[data-user="xiaowang"]')).toContainText("已停用");
	expect(await loginStatus(controlPlane, "xiaowang", reset)).toBe(401);
	await table.locator('[data-user="xiaowang"]').getByRole("button", { name: "恢复" }).click();
	await page
		.getByRole("dialog", { name: /恢复 .*？/ })
		.getByRole("button", { name: "恢复" })
		.click();
	await expect(table.locator('[data-user="xiaowang"]')).toContainText("正常");
	expect(await loginStatus(controlPlane, "xiaowang", reset)).toBe(200);

	// 密码没有进过地址，也没有进浏览器的存储。
	expect(page.url()).not.toContain(password);
	expect(page.url()).not.toContain(reset);
	const stored = await page.evaluate(() =>
		JSON.stringify([
			{ ...localStorage },
			{ ...sessionStorage },
			document.cookie,
			location.href,
			performance.getEntriesByType("resource").map((entry) => entry.name),
		]),
	);
	expect(stored).not.toContain(password);
	expect(stored).not.toContain(reset);
});

test("停用自己、重置自己的密码：照控制面的原因说明，重置的指向「修改密码」", async ({ page }) => {
	await page.goto("/admin/users");
	const row = page.locator('[data-user="tester"]');
	await expect(row).toContainText("你");
	await row.getByRole("button", { name: "停用" }).click();
	const disable = page.getByRole("dialog", { name: /停用 .*？/ });
	await disable.getByRole("button", { name: "停用" }).click();
	await expect(disable.getByRole("alert")).toContainText("不能停用自己");
	await disable.getByRole("button", { name: "取消" }).click();

	await row.getByRole("button", { name: "重置密码" }).click();
	const reset = page.getByRole("dialog", { name: /重置 .* 的密码/ });
	await reset.getByLabel(/^新密码/).fill("whatever-password-1");
	await reset.getByLabel(/^再输入一遍新密码/).fill("whatever-password-1");
	await reset.getByRole("button", { name: "重置密码" }).click();
	const alert = reset.getByRole("alert");
	await expect(alert).toContainText("不能重置自己的密码");
	await expect(alert).toContainText("修改密码");
	// 失败后不回显：两个密码框清空了，错误文字里没有密码。
	await expect(reset.getByLabel(/^新密码/)).toHaveValue("");
	await expect(reset.getByLabel(/^再输入一遍新密码/)).toHaveValue("");
	await expect(alert).not.toContainText("whatever-password-1");
});

test("建用户失败（登录名已经有人用）：写明原因，不回显密码", async ({ page }) => {
	const password = "dup-password-123";
	await page.goto("/admin/users");
	await page.getByRole("button", { name: "建用户" }).click();
	const dialog = await fillNewUser(page, { login: "tester", name: "重名", password });
	await dialog.getByRole("button", { name: "建用户" }).click();
	const alert = dialog.getByRole("alert");
	await expect(alert).toContainText("这个登录名已经有人用了");
	await expect(alert).not.toContainText(password);
	await expect(dialog.getByLabel(/^初始密码/)).toHaveValue("");
	await expect(dialog.getByLabel(/^再输入一遍初始密码/)).toHaveValue("");
	await expect(dialog.getByLabel("登录名")).toHaveValue("tester");
	await expect(page.locator("body")).not.toContainText(password);
	expect(page.url()).not.toContain(password);
});

test("不是平台管理员：账号菜单里没有入口，直接打开页面写明没有权限、不请求用户接口", async ({
	page,
	controlPlane,
}) => {
	await signInAs(page.context(), controlPlane, { login: "bob", role: "project_admin" });
	await page.goto("/");
	await accountMenu(page, "bob").click();
	await expect(page.getByRole("menuitem", { name: "修改密码…" })).toBeVisible();
	await expect(page.getByRole("menuitem", { name: "用户", exact: true })).toHaveCount(0);
	await page.keyboard.press("Escape");
	const requested: string[] = [];
	page.on("request", (request) => {
		if (/\/api\/users(\/|\?|$)/.test(request.url())) requested.push(request.url());
	});
	await page.goto("/admin/users");
	await expect(page.getByRole("region", { name: "没有权限" })).toBeVisible();
	await expect(page.getByText("用户管理只有平台管理员能用")).toBeVisible();
	await expect(page.getByRole("button", { name: "建用户" })).toHaveCount(0);
	await expect(page.getByRole("table", { name: "用户" })).toHaveCount(0);
	await page.waitForLoadState("networkidle");
	expect(requested).toEqual([]);
	// 服务端自己也拒绝：页面不是边界。
	const direct = await page.request.get("/api/users");
	expect(direct.status()).toBe(403);
});

test("密码不进共享的缓存：建用户、重置密码的成功和失败之后，TanStack Query 的 MutationCache 里都没有提交的密码", async ({
	page,
}) => {
	const created = "cache-create-password-1";
	const duplicate = "cache-duplicate-password-2";
	const reset = "cache-reset-password-3";
	const refused = "cache-refused-password-4";
	await page.goto("/admin/users");
	await expect(page.locator('[data-user="tester"]')).toBeVisible();
	// 建用户成功。
	await page.getByRole("button", { name: "建用户" }).click();
	let dialog = await fillNewUser(page, { login: "cachey", name: "缓存", password: created });
	await dialog.getByRole("button", { name: "建用户" }).click();
	await expect(dialog).toBeHidden();
	// 建用户失败（登录名重复）。
	await page.getByRole("button", { name: "建用户" }).click();
	dialog = await fillNewUser(page, { login: "cachey", name: "重名", password: duplicate });
	await dialog.getByRole("button", { name: "建用户" }).click();
	await expect(dialog.getByRole("alert")).toContainText("已经有人用了");
	await dialog.getByRole("button", { name: "取消" }).click();
	// 重置密码成功。
	await page.locator('[data-user="cachey"]').getByRole("button", { name: "重置密码" }).click();
	dialog = page.getByRole("dialog", { name: /重置 .* 的密码/ });
	await dialog.getByLabel(/^新密码/).fill(reset);
	await dialog.getByLabel(/^再输入一遍新密码/).fill(reset);
	await dialog.getByRole("button", { name: "重置密码" }).click();
	await expect(dialog).toBeHidden();
	// 重置密码失败（不能重置自己的）。
	await page.locator('[data-user="tester"]').getByRole("button", { name: "重置密码" }).click();
	dialog = page.getByRole("dialog", { name: /重置 .* 的密码/ });
	await dialog.getByLabel(/^新密码/).fill(refused);
	await dialog.getByLabel(/^再输入一遍新密码/).fill(refused);
	await dialog.getByRole("button", { name: "重置密码" }).click();
	await expect(dialog.getByRole("alert")).toContainText("不能重置自己的密码");
	// 弹窗开着的时候（失败之后）缓存里也没有；取消之后也没有。
	let dump = await mutationCacheDump(page);
	for (const secret of [created, duplicate, reset, refused])
		expect(dump.text).not.toContain(secret);
	await dialog.getByRole("button", { name: "取消" }).click();
	// 探针确实看得见 mutation：停用、恢复走 useMutation（没有密码），缓存里应该多出来。
	await page.locator('[data-user="cachey"]').getByRole("button", { name: "停用" }).click();
	await page
		.getByRole("dialog", { name: /停用 .*？/ })
		.getByRole("button", { name: "停用" })
		.click();
	await expect(page.locator('[data-user="cachey"]')).toContainText("已停用");
	dump = await mutationCacheDump(page);
	expect(dump.count).toBeGreaterThan(0);
	for (const secret of [created, duplicate, reset, refused])
		expect(dump.text).not.toContain(secret);
});

test("弹窗取消、关掉之后输入当场清掉（不等下次打开）：重新打开时是空的，登录名和密码都不留", async ({
	page,
}) => {
	await page.goto("/admin/users");
	await page.getByRole("button", { name: "建用户" }).click();
	let dialog = await fillNewUser(page, {
		login: "gone",
		name: "x",
		password: "stay-gone-password-1",
	});
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await page.getByRole("button", { name: "建用户" }).click();
	dialog = page.getByRole("dialog", { name: "建用户" });
	await expect(dialog.getByLabel("登录名")).toHaveValue("");
	await expect(dialog.getByLabel(/^初始密码/)).toHaveValue("");
	await expect(dialog.getByLabel(/^再输入一遍初始密码/)).toHaveValue("");
});

// 建用户的请求被扣住的时候（第 2 轮审查）：① 请求发出的那一刻两个密码框已经是空的；② 取消、重新打开、填一份新表之后，
// 放行旧请求，旧请求的结果不碰新表单（成功不关它、失败不把错误写进去）；成功的话用户列表照样刷新。
for (const outcome of ["success", "failure"] as const) {
	test(`建用户的请求在途中取消、重新打开：旧请求${outcome === "success" ? "成功" : "失败"}之后新表单原样不动`, async ({
		page,
	}) => {
		const password = "held-password-123";
		let release: (() => void) | undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let atRequest: { password: string; again: string } | undefined;
		await page.route(
			(url) => url.pathname === "/api/users",
			async (route) => {
				if (route.request().method() !== "POST") return route.fallback();
				// 请求到这里时，页面上的两个密码框是什么。
				atRequest = await page.evaluate(() => {
					const boxes = [...document.querySelectorAll<HTMLInputElement>('input[type="password"]')];
					return { password: boxes[0]?.value ?? "?", again: boxes[1]?.value ?? "?" };
				});
				await held;
				if (outcome === "failure") {
					return route.fulfill({
						status: 409,
						contentType: "application/json",
						body: JSON.stringify({ error: { code: "login_name_taken", message: "占用了" } }),
					});
				}
				return route.fallback();
			},
		);
		await page.goto("/admin/users");
		await page.getByRole("button", { name: "建用户" }).click();
		let dialog = await fillNewUser(page, { login: "heldone", name: "旧", password });
		await dialog.getByRole("button", { name: "建用户" }).click();
		await expect.poll(() => atRequest).toEqual({ password: "", again: "" });
		// 请求还没回来：取消，重新打开，填一份新表。
		await dialog.getByRole("button", { name: "取消" }).click();
		await expect(dialog).toBeHidden();
		await page.getByRole("button", { name: "建用户" }).click();
		dialog = await fillNewUser(page, {
			login: "newform",
			name: "新",
			password: "other-password-456",
		});
		const settled = page.waitForResponse(
			(r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/users",
		);
		release?.();
		await settled;
		// 响应回到页面之后让页面处理完（两帧），再看新表单有没有被动过。
		await page.evaluate(
			() =>
				new Promise<void>((done) =>
					requestAnimationFrame(() => requestAnimationFrame(() => done())),
				),
		);
		await expect(dialog).toBeVisible();
		await expect(dialog.getByLabel("登录名")).toHaveValue("newform");
		await expect(dialog.getByLabel("显示名")).toHaveValue("新");
		await expect(dialog.getByLabel(/^初始密码/)).toHaveValue("other-password-456");
		await expect(dialog.getByRole("alert")).toHaveCount(0);
		if (outcome === "success") {
			// 旧请求建成了：列表刷新后能看到，新表单还开着。
			await expect(page.locator('[data-user="heldone"]')).toBeVisible();
		}
	});
}

// 关闭那一刻（不是等弹窗卸载、重新打开之后）两个密码框就是空的：退出动画期间节点还挂着，原值不能留在 DOM 里。
// 在同一个同步步骤里触发关闭、读两个框：关闭处理（同步）已经做完、节点还没卸载。
for (const how of ["取消", "Esc"] as const) {
	for (const which of ["建用户", "重置密码"] as const) {
		test(`${which}弹窗里填了密码、没提交就${how}：关闭处理完成时（节点还挂着）两个密码框已经是空的`, async ({
			page,
		}) => {
			const typed = "typed-not-submitted-1";
			await page.goto("/admin/users");
			if (which === "建用户") {
				await page.getByRole("button", { name: "建用户" }).click();
				await fillNewUser(page, { login: "closing", name: "x", password: typed });
			} else {
				await page
					.locator('[data-user="tester"]')
					.getByRole("button", { name: "重置密码" })
					.click();
				const reset = page.getByRole("dialog", { name: /重置 .* 的密码/ });
				await reset.getByLabel(/^新密码/).fill(typed);
				await reset.getByLabel(/^再输入一遍新密码/).fill(typed);
			}
			const seen = await page.evaluate((how) => {
				const boxes = [...document.querySelectorAll<HTMLInputElement>('input[type="password"]')];
				const before = boxes.map((box) => box.value);
				if (how === "取消") {
					const cancel = [...document.querySelectorAll("button")].find(
						(b) => b.textContent?.trim() === "取消",
					);
					cancel?.click();
				} else {
					boxes[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
				}
				return {
					before,
					after: boxes.map((box) => box.value),
					stillMounted: boxes.every((box) => box.isConnected),
				};
			}, how);
			expect(seen.before).toEqual([typed, typed]);
			expect(seen.after).toEqual(["", ""]);
			expect(seen.stillMounted, "读的时候节点还挂着（不是卸载之后的新框）").toBe(true);
		});
	}
}

// 父组件直接把 open 置成 false（不经弹窗自己的 close）：关闭提交的那一刻（MutationObserver 的回调在 DOM 提交之后、绘制之前、
// 普通的 useEffect 之前）两个密码框已经是空的，节点还挂着。页面上没有哪个按钮会这样关，所以从弹窗的 React fiber 往上找
// 那个持有 `true` 的 open 状态，直接把它设成 false（等于父组件改了 prop）。
for (const which of ["建用户", "重置密码"] as const) {
	test(`${which}弹窗：父组件直接把 open 置成 false，关闭提交的那一刻两个密码框已经是空的，节点还挂着`, async ({
		page,
	}) => {
		const typed = "typed-parent-closes-1";
		await page.goto("/admin/users");
		if (which === "建用户") {
			await page.getByRole("button", { name: "建用户" }).click();
			await fillNewUser(page, { login: "parentclose", name: "x", password: typed });
		} else {
			await page.locator('[data-user="tester"]').getByRole("button", { name: "重置密码" }).click();
			const reset = page.getByRole("dialog", { name: /重置 .* 的密码/ });
			await reset.getByLabel(/^新密码/).fill(typed);
			await reset.getByLabel(/^再输入一遍新密码/).fill(typed);
		}
		const seen = await page.evaluate(
			() =>
				new Promise<{ before: string[]; atCommit: string[]; mounted: boolean; closedBy: string }>(
					(resolve, reject) => {
						type Hook = {
							memoizedState: unknown;
							next: Hook | null;
							queue?: { dispatch?: (v: boolean) => void };
						};
						type Fiber = {
							return: Fiber | null;
							memoizedState: Hook | null;
							memoizedProps: Record<string, unknown> | null;
							tag: number;
						};
						const boxes = [
							...document.querySelectorAll<HTMLInputElement>('input[type="password"]'),
						];
						const before = boxes.map((box) => box.value);
						const dialog = boxes[0]?.closest('[role="dialog"]');
						if (!dialog) return reject(new Error("没有弹窗"));
						const key = Object.keys(dialog).find((k) => k.startsWith("__reactFiber$"));
						// 先找到我们自己的弹窗组件（props 里有 open、onOpenChange，和 onCreated 或 user），再从它的父组件往上找 open 状态：
						// 不能从弹窗的 DOM 往上直接找，中间的第三方组件里也有值为 true 的状态。
						let own = (dialog as unknown as Record<string, Fiber>)[key as string] ?? null;
						while (own) {
							const props = own.memoizedProps;
							if (
								own.tag === 0 &&
								props &&
								props.open === true &&
								typeof props.onOpenChange === "function" &&
								("onCreated" in props || "user" in props)
							)
								break;
							own = own.return;
						}
						if (!own) return reject(new Error("找不到我们自己的弹窗组件"));
						let fiber: Fiber | null = own.return;
						let dispatch: ((v: boolean) => void) | undefined;
						// 往上找最近的、持有值为 true 的布尔状态（父组件里的 open）的函数组件。
						for (; fiber && !dispatch; fiber = fiber.return) {
							if (fiber.tag !== 0) continue;
							for (let hook = fiber.memoizedState; hook; hook = hook.next) {
								if (hook.memoizedState === true && hook.queue?.dispatch) {
									dispatch = hook.queue.dispatch;
									break;
								}
							}
						}
						if (!dispatch) return reject(new Error("找不到父组件的 open 状态"));
						// 在这次渲染提交（含布局阶段）之后、普通 useEffect 之前读。调度器在一个任务里会接着跑下一个任务（包括提交里新排的 useEffect），
						// 除非这个任务已经超过 5 毫秒：所以提交里的第一次 DOM 修改忙等 30 毫秒，让调度器在提交之后让出，useEffect 留到下一个宏任务；
						// MutationObserver 的回调是这个宏任务结束时的微任务，正好看到「提交和布局阶段做完、useEffect 还没跑」的状态。
						const slow = Node.prototype.removeChild;
						const slowSet = Element.prototype.setAttribute;
						let armed = true;
						const stall = () => {
							if (!armed) return;
							armed = false;
							const start = performance.now();
							while (performance.now() - start < 30);
							Node.prototype.removeChild = slow;
							Element.prototype.setAttribute = slowSet;
						};
						Node.prototype.removeChild = function <T extends Node>(this: Node, child: T): T {
							stall();
							return slow.call(this, child) as T;
						};
						Element.prototype.setAttribute = function (this: Element, name: string, value: string) {
							stall();
							return slowSet.call(this, name, value);
						};
						const watcher = new MutationObserver(() => {
							watcher.disconnect();
							resolve({
								before,
								atCommit: boxes.map((box) => box.value),
								mounted: boxes.every((box) => box.isConnected),
								closedBy: "mutation",
							});
						});
						watcher.observe(document.body, { attributes: true, childList: true, subtree: true });
						dispatch(false);
					},
				),
		);
		expect(seen.before).toEqual([typed, typed]);
		expect(seen.atCommit).toEqual(["", ""]);
		expect(seen.mounted, "读的时候节点还挂着").toBe(true);
	});
}
