import { authApi } from "@sfly/schema";
import { callApi } from "./api";
import { getIdentity, subscribeIdentity } from "./identity";
import {
	applyAccountTheme,
	installThemePreference,
	storedTheme,
	type Theme,
	writeStoredTheme,
} from "./theme";

/**
 * 登录用户的账号偏好同步（#1424，D-02）：
 * - 启动时 `initTheme()` / index.html 内联脚本仍同步读 localStorage 的缓存（防闪烁）；身份变成 `user`（首次
 *   `refreshIdentity()`、登录、初始化、换用户）后拉一次 `GET /auth/me/preferences`，把账号偏好落到页面和
 *   localStorage 缓存（下次启动先按缓存画，再以账号偏好为准）；
 * - 已登录时用户切换主题（`setTheme`）仍立刻写本地缓存、挂 `data-theme`、通知订阅者（乐观生效），同时在
 *   `ThemePreference` 接缝上依次把最新选择 `PUT /auth/me/preferences` 写回账号——串行发送、只留最新一个待写：
 *   快速连点时前一个请求晚到也盖不掉后一个；失败（网络、401、5xx）静默降级，本地照常生效，401 由 `api.ts`
 *   的 `noteUnauthorized` 照常处理；
 * - 未登录（`anonymous` / `unknown`）不发任何偏好请求，只走 localStorage；
 * - 竞态（`generation` 计数）：用户主动切主题、登出或换用户都会加一，之前发出的 GET 回来时对不上就丢弃——
 *   过期的账号偏好不能盖掉用户刚选的主题，也不能套到已经登出或换了的账号上。
 */
export function initThemeAccountSync(): () => void {
	let stopped = false;
	/** 身份（用户）或用户选择每变一次加一：在途 GET 回来时对不上就丢弃。 */
	let generation = 0;
	/** 正在同步 / 已经同步过账号偏好的用户 id；没有登录时为 null。 */
	let syncedUserId: string | null = null;
	/** 等待写回账号的最新主题（串行发送，中间的选择直接被后一个覆盖）。 */
	let pendingPut: Theme | null = null;
	let draining = false;

	const isUser = (userId: string): boolean => {
		const current = getIdentity();
		return current.status === "user" && current.user.id === userId;
	};

	const fetchPreferences = async (userId: string, token: number): Promise<void> => {
		try {
			const preferences = await callApi(authApi.getPreferences);
			if (stopped || token !== generation || !isUser(userId)) return;
			applyAccountTheme(preferences.theme);
		} catch {
			// 静默降级：保留 localStorage 缓存的主题；401 由 api.ts 的 noteUnauthorized 处理。
		}
	};

	const drainPuts = async (): Promise<void> => {
		draining = true;
		try {
			while (!stopped && pendingPut !== null) {
				const current = getIdentity();
				if (current.status !== "user") {
					pendingPut = null;
					break;
				}
				const userId = current.user.id;
				const theme = pendingPut;
				pendingPut = null;
				try {
					await callApi(authApi.updatePreferences, { body: { theme } });
				} catch {
					// 静默降级：本地已经乐观生效，写回失败不改页面；401 由 api.ts 的 noteUnauthorized 处理。
				}
				if (!isUser(userId)) {
					pendingPut = null;
					break;
				}
			}
		} finally {
			draining = false;
		}
	};

	const noteUserChoice = (theme: Theme): void => {
		// 用户刚做了选择：之前发出的 GET 已经过期，不能再盖回来。
		generation += 1;
		const current = getIdentity();
		if (current.status !== "user") return;
		pendingPut = theme;
		if (!draining) void drainPuts();
	};

	const onIdentityChange = (): void => {
		if (stopped) return;
		const current = getIdentity();
		if (current.status === "user") {
			if (syncedUserId === current.user.id) return;
			syncedUserId = current.user.id;
			generation += 1;
			pendingPut = null;
			void fetchPreferences(current.user.id, generation);
			return;
		}
		if (syncedUserId !== null) {
			// 登出或身份未定：在途 GET 与待写回的选择都属于上一个人，作废。
			syncedUserId = null;
			generation += 1;
			pendingPut = null;
		}
	};

	const uninstallPreference = installThemePreference({
		read: (storage) => storedTheme(storage),
		write: (theme, storage) => {
			const wrote = writeStoredTheme(theme, storage);
			noteUserChoice(theme);
			return wrote;
		},
	});
	const unsubscribe = subscribeIdentity(onIdentityChange);
	// 挂载时身份可能已经是 user（比如模块晚于 refreshIdentity 加载）：补一次同步。
	onIdentityChange();

	return () => {
		stopped = true;
		pendingPut = null;
		unsubscribe();
		uninstallPreference();
	};
}
