/**
 * 主题挂载（docs/design/iris/M4-spec/SPEC.md 的 8.5）：`<html data-theme>`，合法值 zinc / iris / aurora / ember / lime。
 * 不设属性 ≡ `data-theme="zinc"`（默认主题极简白）；非法值不写属性，回落 zinc。
 * 这里只做白名单校验、写属性与读 localStorage 键 `sfly.theme` 的初始化；
 * 完整入口与账号偏好归 #1401。index.html 的内联启动脚本在样式生效前做同一件事（防闪烁）。
 */
export const THEMES = ["zinc", "iris", "aurora", "ember", "lime"] as const;
export type Theme = (typeof THEMES)[number];
export const DEFAULT_THEME: Theme = "zinc";
export const THEME_STORAGE_KEY = "sfly.theme";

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

type ThemeStorage = Pick<Storage, "getItem">;

/** localStorage 被禁用（隐私模式、策略）时访问本身就会抛错，连读都包在 try 里。 */
function defaultStorage(): ThemeStorage | undefined {
	try {
		return typeof localStorage === "undefined" ? undefined : localStorage;
	} catch {
		return undefined;
	}
}

/** 读 localStorage 的 `sfly.theme`；读不到、抛错或值非法都返回默认 zinc。 */
export function storedTheme(storage: ThemeStorage | undefined = defaultStorage()): Theme {
	try {
		const value = storage?.getItem(THEME_STORAGE_KEY);
		return isTheme(value) ? value : DEFAULT_THEME;
	} catch {
		return DEFAULT_THEME;
	}
}

/** 启动时按 localStorage 的 `sfly.theme` 挂 `data-theme`。 */
export function initTheme(
	root: HTMLElement | undefined = defaultRoot(),
	storage: ThemeStorage | undefined = defaultStorage(),
): Theme {
	return applyTheme(storedTheme(storage), root);
}
