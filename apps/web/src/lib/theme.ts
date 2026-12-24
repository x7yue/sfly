import { useSyncExternalStore } from "react";

/**
 * 主题挂载与切换的底层（docs/design/iris/M4-spec/SPEC.md 的 8.5；issue #1401）：
 * - `<html data-theme>` 的合法值是 zinc / iris / aurora / ember / lime；不设属性 ≡ `data-theme="zinc"`（默认极简白），
 *   非法值不写属性、回落 zinc；
 * - 入口是账号菜单里的「主题 ▸」子菜单（ThemeMenu），这里只管选项元数据、读写当前主题、通知订阅者与跨标签页同步；
 * - 偏好读写封装成 ThemePreference 接缝：未登录走 localStorage 的 `sfly.theme`；登录后的账号偏好同步
 *   （#1424）由 `theme-account.ts` 挂在接缝上，启动时的同步读取仍然走 localStorage（防闪烁）；
 * - index.html 的内联启动脚本在样式生效前按同一规则挂 data-theme（防闪烁）。
 */
export const THEMES = ["zinc", "iris", "aurora", "ember", "lime"] as const;
export type Theme = (typeof THEMES)[number];
export const DEFAULT_THEME: Theme = "zinc";
export const THEME_STORAGE_KEY = "sfly.theme";

export interface ThemeOption {
	readonly id: Theme;
	/** 中文名，与冻结的 iris-themes.json 的 labels.<id>.zh 一致。 */
	readonly name: string;
	readonly isDefault: boolean;
}

/** 主题切换菜单列出的 5 套主题（顺序与冻结的 iris-themes.json 的 order 一致）。 */
export const THEME_OPTIONS: readonly ThemeOption[] = [
	{ id: "zinc", name: "极简白", isDefault: true },
	{ id: "iris", name: "鸢尾紫", isDefault: false },
	{ id: "aurora", name: "极光青", isDefault: false },
	{ id: "ember", name: "余烬琥珀", isDefault: false },
	{ id: "lime", name: "石墨青柠", isDefault: false },
];

export function isTheme(value: unknown): value is Theme {
	return typeof value === "string" && (THEMES as readonly string[]).includes(value);
}

/** 没有 DOM 环境（Node 里直接 import 调这些函数）时返回 undefined，不抛 ReferenceError。 */
function defaultRoot(): HTMLElement | undefined {
	try {
		return typeof document === "undefined" ? undefined : document.documentElement;
	} catch {
		return undefined;
	}
}

export type ThemeReadStorage = Pick<Storage, "getItem">;
type ThemeWriteStorage = Pick<Storage, "setItem">;
type ThemeStorage = ThemeReadStorage & ThemeWriteStorage;

/** localStorage 被禁用（隐私模式、策略）时访问本身就会抛错，连读都包在 try 里。 */
function defaultStorage(): ThemeStorage | undefined {
	try {
		return typeof localStorage === "undefined" ? undefined : localStorage;
	} catch {
		return undefined;
	}
}

/** 只用到 storage 事件的 window；没有 window（Node）时 undefined。 */
export interface ThemeSyncTarget {
	addEventListener(type: "storage", listener: (event: { key: string | null }) => void): void;
	removeEventListener(type: "storage", listener: (event: { key: string | null }) => void): void;
}

function defaultWindow(): ThemeSyncTarget | undefined {
	try {
		if (typeof window === "undefined") return undefined;
		// 源码树检查（reference-scan）只放行对全局对象点号调用、不放行把 window 本身当值传出去。
		return {
			addEventListener: (type, listener) => window.addEventListener(type, listener),
			removeEventListener: (type, listener) => window.removeEventListener(type, listener),
		};
	} catch {
		return undefined;
	}
}

/**
 * 把主题写到根元素：zinc（默认）移除属性；其它合法值写 `data-theme`；非法值按 zinc 处理。返回实际生效的主题。
 * 没有根元素（没有 document）时只做校验并返回生效值，不碰 DOM。
 */
export function applyTheme(theme: unknown, root: HTMLElement | undefined = defaultRoot()): Theme {
	const next = isTheme(theme) ? theme : DEFAULT_THEME;
	if (!root) return next;
	if (next === DEFAULT_THEME) root.removeAttribute("data-theme");
	else root.dataset.theme = next;
	return next;
}

/** 根元素当前生效的主题（读 `data-theme`）；没有属性或非法值都是 zinc。 */
export function activeTheme(root: HTMLElement | undefined = defaultRoot()): Theme {
	if (!root) return DEFAULT_THEME;
	const value = root.dataset?.theme;
	return isTheme(value) ? value : DEFAULT_THEME;
}

/** 读 localStorage 的 `sfly.theme`；读不到、抛错或值非法都返回默认 zinc。 */
export function storedTheme(storage: ThemeReadStorage | undefined = defaultStorage()): Theme {
	try {
		const value = storage?.getItem(THEME_STORAGE_KEY);
		return isTheme(value) ? value : DEFAULT_THEME;
	} catch {
		return DEFAULT_THEME;
	}
}

/** 把主题写进 localStorage 的 `sfly.theme`（非法值按 zinc 写）；存储不可用或抛错时返回 false，不抛。 */
export function writeStoredTheme(
	theme: unknown,
	storage: ThemeWriteStorage | undefined = defaultStorage(),
): boolean {
	if (!storage) return false;
	const next = isTheme(theme) ? theme : DEFAULT_THEME;
	try {
		storage.setItem(THEME_STORAGE_KEY, next);
		return true;
	} catch {
		return false;
	}
}

/**
 * 主题偏好的读写接缝：缺省是 localStorage 的 `sfly.theme`（未登录见 #1401 / D-02）；
 * 登录态的账号偏好同步（#1424）由 `theme-account.ts` 在这个接缝上包一层写入（本地缓存 + 账号偏好 PUT）。
 */
export interface ThemePreference {
	read(storage?: ThemeReadStorage): Theme;
	write(theme: Theme, storage?: ThemeWriteStorage): boolean;
}

const LOCAL_STORAGE_PREFERENCE: ThemePreference = {
	read: (storage = defaultStorage()) => storedTheme(storage),
	write: (theme, storage = defaultStorage()) => writeStoredTheme(theme, storage),
};

let preference: ThemePreference = LOCAL_STORAGE_PREFERENCE;

/** 换主题偏好来源，返回恢复原来源的函数。 */
export function installThemePreference(next: ThemePreference): () => void {
	const previous = preference;
	preference = next;
	publish();
	return () => {
		if (preference === next) {
			preference = previous;
			publish();
		}
	};
}

const listeners = new Set<() => void>();

function publish() {
	for (const listener of [...listeners]) listener();
}

/** 订阅当前主题的变化（setTheme、别的标签页改了 sfly.theme、换偏好来源）。 */
export function subscribeTheme(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** 启动时按偏好来源挂 `data-theme`（缺省读 localStorage 的 `sfly.theme`）。 */
export function initTheme(
	root: HTMLElement | undefined = defaultRoot(),
	storage: ThemeReadStorage | undefined = defaultStorage(),
): Theme {
	return applyTheme(preference.read(storage), root);
}

/**
 * 跟随别的标签页里的主题切换：storage 事件里 key 是 `sfly.theme`（或整个存储被清空 key 为 null）时
 * 重新按偏好来源挂 `data-theme` 并通知订阅者。返回取消监听的函数。
 */
export function initThemeSync(
	root: HTMLElement | undefined = defaultRoot(),
	storage: ThemeStorage | undefined = defaultStorage(),
	win: ThemeSyncTarget | undefined = defaultWindow(),
): () => void {
	if (!win) return () => {};
	const onStorage = (event: { key: string | null }) => {
		if (event.key !== null && event.key !== THEME_STORAGE_KEY) return;
		applyTheme(preference.read(storage), root);
		publish();
	};
	win.addEventListener("storage", onStorage);
	return () => win.removeEventListener("storage", onStorage);
}

/**
 * 切换主题：规范化为合法值（非法值按 zinc），写偏好来源，挂 `data-theme`，通知订阅者。返回实际生效的主题。
 * 存储不可用（写失败）时仍然在本次页面里生效。
 */
export function setTheme(
	theme: unknown,
	root: HTMLElement | undefined = defaultRoot(),
	storage: ThemeStorage | undefined = defaultStorage(),
): Theme {
	const next = isTheme(theme) ? theme : DEFAULT_THEME;
	preference.write(next, storage);
	applyTheme(next, root);
	publish();
	return next;
}

/**
 * 把账号偏好拉回来的主题落到页面和本地缓存：写 `sfly.theme`（下次启动的防闪烁脚本读它）、挂 `data-theme`、通知订阅者。
 * 非法值按 zinc 处理，存储不可用时页面内照样生效。返回实际生效的主题。
 */
export function applyAccountTheme(
	theme: unknown,
	root: HTMLElement | undefined = defaultRoot(),
	storage: ThemeWriteStorage | undefined = defaultStorage(),
): Theme {
	const next = isTheme(theme) ? theme : DEFAULT_THEME;
	writeStoredTheme(next, storage);
	applyTheme(next, root);
	publish();
	return next;
}

/** 当前主题的响应式读取（菜单勾选状态用）；服务端渲染 / 没有 DOM 时是默认 zinc。 */
export function useTheme(): Theme {
	return useSyncExternalStore(subscribeTheme, activeTheme, () => DEFAULT_THEME);
}
