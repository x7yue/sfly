import { DEFAULT_THEME_PREFERENCE, THEME_PREFERENCES } from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCurrentUser } from "#/lib/identity";
import {
	activeTheme,
	DEFAULT_THEME,
	initTheme,
	setTheme,
	subscribeTheme,
	THEME_STORAGE_KEY,
	THEMES,
	type Theme,
} from "#/lib/theme";
import { initThemeAccountSync } from "#/lib/theme-account";

/**
 * 登录用户的账号偏好同步（#1424，D-02）：
 *   1. 身份变成 user 拉一次 GET /auth/me/preferences，应用并写回 localStorage 缓存；
 *   2. 已登录 setTheme 立刻乐观生效，并经接缝串行 PUT 最新选择；失败静默降级；
 *   3. 竞态：用户先切主题后过期的 GET 不覆盖；登出 / 换用户后过期的 GET 丢弃；
 *   4. 未登录不请求接口，只走 localStorage；
 *   5. THEMES 与 schema 的 THEME_PREFERENCES 一致。
 */

const USER = {
	id: "u1",
	login_name: "root",
	display_name: "管理员",
	is_platform_admin: true,
	scopes: [],
};
const OTHER = {
	id: "u2",
	login_name: "alice",
	display_name: "爱丽丝",
	is_platform_admin: false,
	scopes: [],
};

function memoryStorage(initial: Record<string, string> = {}) {
	const data = new Map(Object.entries(initial));
	return {
		data,
		getItem: (key: string) => data.get(key) ?? null,
		setItem: (key: string, value: string) => {
			data.set(key, String(value));
		},
		removeItem: (key: string) => {
			data.delete(key);
		},
	};
}

function fakeRoot() {
	const el = {
		dataset: {} as Record<string, string>,
		removeAttribute(name: string) {
			if (name === "data-theme") delete el.dataset.theme;
		},
	} as unknown as HTMLElement;
	return el;
}

interface PendingRequest {
	method: string;
	url: string;
	body: unknown;
	resolve: (response: Response) => void;
	reject: (error: unknown) => void;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("登录用户的账号偏好同步（#1424）", () => {
	let storage: ReturnType<typeof memoryStorage>;
	let root: HTMLElement;
	let requests: PendingRequest[];
	let stop: (() => void) | undefined;
	let unsubscribeTheme: (() => void) | undefined;

	const answer = (index: number, body: unknown, status = 200) => {
		const request = requests[index];
		if (!request) throw new Error(`没有第 ${index} 个请求（共 ${requests.length} 个）`);
		request.resolve(Response.json(body, { status }));
	};
	const fail = (index: number, error: unknown = new TypeError("network down")) => {
		const request = requests[index];
		if (!request) throw new Error(`没有第 ${index} 个请求（共 ${requests.length} 个）`);
		request.reject(error);
	};
	const waitForRequests = async (count: number) => {
		await vi.waitFor(() => expect(requests.length).toBe(count));
	};

	beforeEach(() => {
		requests = [];
		storage = memoryStorage();
		root = fakeRoot();
		vi.stubGlobal("localStorage", storage);
		vi.stubGlobal("document", { documentElement: root });
		vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			return new Promise<Response>((resolve, reject) => {
				requests.push({ method, url, body, resolve, reject });
			});
		});
		setCurrentUser(null);
	});

	afterEach(() => {
		stop?.();
		stop = undefined;
		unsubscribeTheme?.();
		unsubscribeTheme = undefined;
		setCurrentUser(null);
		vi.unstubAllGlobals();
	});

	it("THEMES 与 @sfly/schema 的 THEME_PREFERENCES 一致，默认主题一致", () => {
		expect([...THEMES]).toEqual([...THEME_PREFERENCES]);
		expect(DEFAULT_THEME).toBe(DEFAULT_THEME_PREFERENCE);
	});

	it("身份变成 user：拉一次 GET /auth/me/preferences，应用主题、写回 localStorage 缓存并通知订阅者（覆盖旧缓存）", async () => {
		storage.data.set(THEME_STORAGE_KEY, "iris");
		stop = initThemeAccountSync();
		const seen: Theme[] = [];
		unsubscribeTheme = subscribeTheme(() => seen.push(activeTheme(root)));

		setCurrentUser(USER);
		await waitForRequests(1);
		expect(requests[0]).toMatchObject({ method: "GET", url: "/api/auth/me/preferences" });

		answer(0, { theme: "ember" });
		await vi.waitFor(() => expect(root.dataset.theme).toBe("ember"));
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("ember");
		expect(seen).toEqual(["ember"]);
		// 刷新后：新的根元素按缓存初始化，仍是账号偏好
		const reloaded = fakeRoot();
		expect(initTheme(reloaded, storage)).toBe("ember");
		expect(reloaded.dataset.theme).toBe("ember");
		expect(requests).toHaveLength(1);
	});

	it("身份本来就是 user（挂载晚于 refreshIdentity）：挂载即拉取", async () => {
		setCurrentUser(USER);
		stop = initThemeAccountSync();
		await waitForRequests(1);
		answer(0, { theme: "lime" });
		await vi.waitFor(() => expect(root.dataset.theme).toBe("lime"));
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("lime");
	});

	it("已登录切换主题：立刻乐观生效，并经 PUT /auth/me/preferences 写回账号", async () => {
		stop = initThemeAccountSync();
		setCurrentUser(USER);
		await waitForRequests(1);
		answer(0, { theme: "zinc" });
		await flush();

		expect(setTheme("iris", root, storage)).toBe("iris");
		expect(root.dataset.theme).toBe("iris");
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("iris");
		await waitForRequests(2);
		expect(requests[1]).toMatchObject({
			method: "PUT",
			url: "/api/auth/me/preferences",
			body: { theme: "iris" },
		});
		answer(1, { theme: "iris" });
		await flush();
		expect(root.dataset.theme).toBe("iris");
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("iris");

		// 切回默认 zinc 同样写回
		setTheme("zinc", root, storage);
		expect(root.dataset.theme).toBeUndefined();
		await waitForRequests(3);
		expect(requests[2]).toMatchObject({ method: "PUT", body: { theme: "zinc" } });
		answer(2, { theme: "zinc" });
		await flush();
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("zinc");
	});

	it("用户在 GET 返回前已经主动切换主题：过期的 GET 不得覆盖新选择", async () => {
		storage.data.set(THEME_STORAGE_KEY, "zinc");
		stop = initThemeAccountSync();
		setCurrentUser(USER);
		await waitForRequests(1);

		// GET 还在途，用户先点了鸢尾紫：立刻生效，并排上 PUT
		setTheme("iris", root, storage);
		expect(root.dataset.theme).toBe("iris");
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("iris");
		await waitForRequests(2);
		expect(requests[1]).toMatchObject({ method: "PUT", body: { theme: "iris" } });

		// 旧的 GET 这时才回来（账号里还是 zinc）：丢弃
		answer(0, { theme: "zinc" });
		await flush();
		expect(root.dataset.theme).toBe("iris");
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("iris");
		answer(1, { theme: "iris" });
		await flush();
		expect(root.dataset.theme).toBe("iris");
	});

	it("GET 返回前已经登出：过期的 GET 丢弃，不把主题套到登录后的页面、不写缓存", async () => {
		storage.data.set(THEME_STORAGE_KEY, "lime");
		stop = initThemeAccountSync();
		setCurrentUser(USER);
		await waitForRequests(1);

		setCurrentUser(null);
		answer(0, { theme: "ember" });
		await flush();
		expect(root.dataset.theme).toBeUndefined();
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("lime");
		// 登出后的切换只走 localStorage，不发 PUT
		setTheme("aurora", root, storage);
		await flush();
		expect(requests).toHaveLength(1);
		expect(root.dataset.theme).toBe("aurora");
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("aurora");
	});

	it("GET 返回前换成了另一个用户：前一个人的 GET 丢弃，新用户拉自己的偏好", async () => {
		storage.data.set(THEME_STORAGE_KEY, "zinc");
		stop = initThemeAccountSync();
		setCurrentUser(USER);
		await waitForRequests(1);

		setCurrentUser(OTHER);
		await waitForRequests(2);
		expect(requests[1]).toMatchObject({ method: "GET", url: "/api/auth/me/preferences" });

		// 前一个人的 GET（ember）晚到：丢弃；新用户的（lime）生效
		answer(0, { theme: "ember" });
		await flush();
		expect(root.dataset.theme).toBeUndefined();
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("zinc");
		answer(1, { theme: "lime" });
		await vi.waitFor(() => expect(root.dataset.theme).toBe("lime"));
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("lime");
	});

	it("切换用户只拉一次偏好：同一用户身份再次通知不重复请求", async () => {
		stop = initThemeAccountSync();
		setCurrentUser(USER);
		await waitForRequests(1);
		answer(0, { theme: "iris" });
		await flush();
		// 同一个用户对象再通知一次（例如 confirmExpired 刷新身份）
		setCurrentUser({ ...USER });
		await flush();
		expect(requests).toHaveLength(1);
	});

	it("未登录 / 身份未知：不发任何偏好请求，只走 localStorage", async () => {
		stop = initThemeAccountSync();
		// 刚挂载时身份是 unknown（beforeEach 里是 anonymous；这里重置为初始场景由订阅前状态覆盖）
		setCurrentUser(null);
		setTheme("ember", root, storage);
		expect(root.dataset.theme).toBe("ember");
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("ember");
		await flush();
		expect(requests).toEqual([]);
		// 新根元素按 localStorage 初始化
		expect(initTheme(fakeRoot(), storage)).toBe("ember");
	});

	it.each([
		["401 未授权", { status: 401, body: { error: { code: "unauthorized", message: "凭据无效" } } }],
		["5xx 服务端错误", { status: 500, body: { error: { code: "internal", message: "出错了" } } }],
		["网络错误", { network: true }],
	])("GET 失败（%s）：静默降级，保留 localStorage 缓存的主题，不抛错", async (_label, outcome) => {
		storage.data.set(THEME_STORAGE_KEY, "iris");
		initTheme(root, storage);
		stop = initThemeAccountSync();
		setCurrentUser(USER);
		await waitForRequests(1);
		if ("network" in outcome) fail(0);
		else answer(0, outcome.body, outcome.status);
		await flush();
		await flush();
		expect(root.dataset.theme).toBe("iris");
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("iris");
		// 之后切换主题仍然照常写回
		setTheme("ember", root, storage);
		await vi.waitFor(() =>
			expect(requests.some((r) => r.method === "PUT" && r.body !== undefined)).toBe(true),
		);
		const put = requests.find((r) => r.method === "PUT");
		expect(put?.body).toEqual({ theme: "ember" });
	});

	it("PUT 失败（5xx / 网络错误）静默降级：本地主题保持乐观结果，不产生未处理的拒绝", async () => {
		const unhandled = vi.fn();
		process.on("unhandledRejection", unhandled);
		try {
			stop = initThemeAccountSync();
			setCurrentUser(USER);
			await waitForRequests(1);
			answer(0, { theme: "zinc" });
			await flush();

			setTheme("aurora", root, storage);
			await waitForRequests(2);
			answer(1, { error: { code: "internal", message: "出错了" } }, 500);
			await flush();

			setTheme("ember", root, storage);
			await waitForRequests(3);
			fail(2);
			await flush();

			// 失败之后还能继续写回
			setTheme("iris", root, storage);
			await waitForRequests(4);
			answer(3, { theme: "iris" });
			await flush();

			expect(root.dataset.theme).toBe("iris");
			expect(storage.data.get(THEME_STORAGE_KEY)).toBe("iris");
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off("unhandledRejection", unhandled);
		}
	});

	it("快速连续点击：串行写回，只保留最新选择；前一个请求失败或晚回都不影响当前状态", async () => {
		stop = initThemeAccountSync();
		setCurrentUser(USER);
		await waitForRequests(1);
		answer(0, { theme: "zinc" });
		await flush();

		setTheme("iris", root, storage);
		setTheme("aurora", root, storage);
		setTheme("lime", root, storage);
		// 乐观立即生效为最后一次选择
		expect(root.dataset.theme).toBe("lime");
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("lime");
		// 串行：前一个 PUT 还没回来，不会并发发出后一个
		await waitForRequests(2);
		expect(requests[1]).toMatchObject({ method: "PUT", body: { theme: "iris" } });
		expect(requests).toHaveLength(2);

		// 第一个请求失败（旧请求异常）：不能破坏当前状态
		fail(1);
		await vi.waitFor(() => expect(requests).toHaveLength(3));
		expect(requests[2]).toMatchObject({ method: "PUT", body: { theme: "lime" } });
		expect(root.dataset.theme).toBe("lime");
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("lime");

		// 中间那个 aurora 被最新的 lime 覆盖，不会补发
		answer(2, { theme: "lime" });
		await flush();
		expect(requests).toHaveLength(3);
		expect(root.dataset.theme).toBe("lime");
	});

	it("PUT 在途时登出：不把过期的写回留给下一个人，也不因回包改状态", async () => {
		stop = initThemeAccountSync();
		setCurrentUser(USER);
		await waitForRequests(1);
		answer(0, { theme: "zinc" });
		await flush();

		setTheme("ember", root, storage);
		await waitForRequests(2);
		setCurrentUser(null);
		// 登出后切主题只写本地，不发 PUT
		setTheme("iris", root, storage);
		answer(1, { theme: "ember" });
		await flush();
		expect(requests).toHaveLength(2);
		expect(root.dataset.theme).toBe("iris");
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("iris");
	});

	it("停用同步后：身份变化不再请求，setTheme 也不写回", async () => {
		stop = initThemeAccountSync();
		setCurrentUser(USER);
		await waitForRequests(1);
		answer(0, { theme: "iris" });
		await flush();
		stop();
		stop = undefined;

		setTheme("ember", root, storage);
		await flush();
		expect(requests).toHaveLength(1);
		expect(root.dataset.theme).toBe("ember");
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("ember");
	});

	it("GET 返回不符合契约的值（开发环境契约校验失败）：按失败静默降级，保留缓存主题", async () => {
		storage.data.set(THEME_STORAGE_KEY, "iris");
		stop = initThemeAccountSync();
		setCurrentUser(USER);
		await waitForRequests(1);
		answer(0, { theme: "solarized" });
		await flush();
		await flush();
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("iris");
		expect(root.dataset.theme).toBeUndefined();
	});
});
