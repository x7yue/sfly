import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	activeTheme,
	DEFAULT_THEME,
	initTheme,
	initThemeSync,
	installThemePreference,
	setTheme,
	subscribeTheme,
	THEME_OPTIONS,
	THEME_STORAGE_KEY,
	THEMES,
	type Theme,
} from "#/lib/theme";

/**
 * 主题切换入口的底层（issue #1401，docs/design/iris/M4-spec/SPEC.md 的 8.5）：
 *   1. 五套主题的中文名、默认项与色板小样和冻结的 iris-themes.json 一致；
 *   2. 切换写 `sfly.theme` 并挂 `data-theme`，刷新后（新的根元素再 initTheme）保持；
 *   3. 缺失 / 非法值回落 zinc（zinc ≡ 无属性）；
 *   4. 切换只动 `data-theme`，不碰样式、类名或别的属性（圆角/字体/动效不变由 design-rules-themes 守）；
 *   5. 偏好读写走一个可替换的接缝（以后换账号偏好来源只换这里），存储抛错不影响页面内切换。
 */

const webRoot = join(import.meta.dirname, "..", "..");
const repoRoot = join(webRoot, "..", "..");
const read = (path: string) => readFileSync(path, "utf8");

const themesJson = JSON.parse(
	read(join(repoRoot, "docs/design/iris/M3-palettes/themes/iris-themes.json")),
) as {
	order: string[];
	default: string;
	labels: Record<string, { zh: string }>;
	palettes: Record<string, { tokens: { color: Record<string, { hex: string }> } }>;
};

afterEach(() => {
	vi.unstubAllGlobals();
});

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
	const removed: string[] = [];
	const el = {
		dataset: {} as Record<string, string>,
		removeAttribute(name: string) {
			removed.push(name);
			if (name === "data-theme") delete el.dataset.theme;
		},
	} as unknown as HTMLElement;
	return { el, removed };
}

/** 记录根元素上发生的每一次读写：切换主题只应该写 data-theme（或把它移除）。 */
function trackingRoot() {
	const ops: string[] = [];
	const data: Record<string, string> = {};
	// removeAttribute 在真实浏览器里也会把这个键从 dataset 里删掉；那是属性移除的副作用，不是额外的操作。
	let removing = false;
	const dataset = new Proxy(data, {
		set(target, prop, value) {
			ops.push(`dataset.${String(prop)}=${String(value)}`);
			if (prop === "theme") {
				target.theme = String(value);
			}
			return true;
		},
		deleteProperty(target, prop) {
			if (!removing) ops.push(`delete dataset.${String(prop)}`);
			delete target[String(prop)];
			return true;
		},
	});
	const el = new Proxy({} as HTMLElement, {
		get(target, prop) {
			if (prop === "dataset") return dataset;
			if (prop === "removeAttribute") {
				return (name: string) => {
					ops.push(`removeAttribute:${name}`);
					removing = true;
					delete dataset.theme;
					removing = false;
				};
			}
			const value = Reflect.get(target, prop);
			return typeof value === "function" ? value.bind(target) : value;
		},
		set(target, prop, value) {
			ops.push(`set:${String(prop)}=${String(value)}`);
			return Reflect.set(target, prop, value);
		},
	});
	return { el, ops };
}

describe("五套主题的选项与色板小样（与冻结的 iris-themes.json 一致）", () => {
	it("按冻结顺序列出 5 套主题：中文名、默认项（只有 zinc 是默认）", () => {
		expect(THEME_OPTIONS.map((option) => option.id)).toEqual([...THEMES]);
		expect(THEME_OPTIONS.map((option) => option.name)).toEqual([
			"极简白",
			"鸢尾紫",
			"极光青",
			"余烬琥珀",
			"石墨青柠",
		]);
		for (const option of THEME_OPTIONS) {
			expect(option.name).toBe(themesJson.labels[option.id]?.zh);
			expect(option.isDefault).toBe(option.id === themesJson.default);
		}
		expect(THEME_OPTIONS.filter((option) => option.isDefault).map((option) => option.id)).toEqual([
			"zinc",
		]);
		expect(DEFAULT_THEME).toBe("zinc");
	});

	it("色板小样来自样式层，五个主题的底色 / 面 / 主操作色与冻结值逐项一致", () => {
		const css = read(join(webRoot, "src", "styles", "theme-swatch.css"));
		const blocks = new Map<string, Map<string, string>>();
		for (const m of css.matchAll(/\[data-swatch="([\w-]+)"\]\s*\{([\s\S]*?)\}/g)) {
			const decls = new Map<string, string>();
			for (const d of (m[2] ?? "").matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
				decls.set(d[1] as string, (d[2] as string).trim().toLowerCase());
			}
			blocks.set(m[1] as string, decls);
		}
		expect([...blocks.keys()]).toEqual([...THEMES]);
		for (const theme of THEMES) {
			const colors = themesJson.palettes[theme]?.tokens.color;
			const decls = blocks.get(theme);
			expect(decls?.get("--swatch-bg"), `${theme} --swatch-bg`).toBe(colors?.bg?.hex.toLowerCase());
			expect(decls?.get("--swatch-surface"), `${theme} --swatch-surface`).toBe(
				colors?.surface?.hex.toLowerCase(),
			);
			expect(decls?.get("--swatch-accent"), `${theme} --swatch-accent`).toBe(
				colors?.accent?.hex.toLowerCase(),
			);
		}
		// 样式入口把色板小样带进来
		expect(read(join(webRoot, "src", "styles", "app.css"))).toContain("./theme-swatch.css");
	});
});

describe("切换与持久化：写 sfly.theme，刷新后保持", () => {
	it("setTheme 写 localStorage 并挂 data-theme；新的根元素 initTheme 读回同一主题", () => {
		const storage = memoryStorage();
		const root = fakeRoot();
		expect(setTheme("iris", root.el, storage)).toBe("iris");
		expect(root.el.dataset.theme).toBe("iris");
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("iris");
		// 模拟刷新：新的根元素，不带属性，重新初始化
		const reloaded = fakeRoot();
		expect(initTheme(reloaded.el, storage)).toBe("iris");
		expect(reloaded.el.dataset.theme).toBe("iris");
	});

	it("切回默认 zinc：移除 data-theme（≡ zinc）并把 zinc 写回存储", () => {
		const storage = memoryStorage({ [THEME_STORAGE_KEY]: "ember" });
		const root = fakeRoot();
		expect(initTheme(root.el, storage)).toBe("ember");
		expect(root.el.dataset.theme).toBe("ember");
		expect(setTheme("zinc", root.el, storage)).toBe("zinc");
		expect("theme" in root.el.dataset).toBe(false);
		expect(root.removed).toContain("data-theme");
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("zinc");
		const reloaded = fakeRoot();
		expect(initTheme(reloaded.el, storage)).toBe("zinc");
		expect("theme" in reloaded.el.dataset).toBe(false);
	});

	it("非法 / 缺失的持久化值回落 zinc（无属性）", () => {
		for (const value of ["solarized", "ZINC", "iris ", "", "zince"]) {
			const root = fakeRoot();
			expect(initTheme(root.el, memoryStorage({ [THEME_STORAGE_KEY]: value }))).toBe("zinc");
			expect("theme" in root.el.dataset).toBe(false);
		}
		const missing = fakeRoot();
		expect(initTheme(missing.el, memoryStorage())).toBe("zinc");
		expect("theme" in missing.el.dataset).toBe(false);
	});

	it("setTheme 收到非法值按 zinc 处理：移除属性、存储写 zinc、返回 zinc", () => {
		const storage = memoryStorage({ [THEME_STORAGE_KEY]: "iris" });
		const root = fakeRoot();
		setTheme("iris", root.el, storage);
		expect(setTheme("solarized" as unknown as Theme, root.el, storage)).toBe("zinc");
		expect("theme" in root.el.dataset).toBe(false);
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("zinc");
	});

	it("activeTheme 从根元素读当前主题：无属性或非法值都是 zinc", () => {
		const root = fakeRoot();
		expect(activeTheme(root.el)).toBe("zinc");
		root.el.dataset.theme = "aurora";
		expect(activeTheme(root.el)).toBe("aurora");
		root.el.dataset.theme = "nope";
		expect(activeTheme(root.el)).toBe("zinc");
		expect(activeTheme(undefined)).toBe("zinc");
	});
});

describe("只改颜色：切换只写 data-theme，不碰样式 / 类名 / 别的属性", () => {
	it("setTheme 对根元素的操作只有 dataset.theme 与 removeAttribute('data-theme')", () => {
		const storage = memoryStorage();
		const root = trackingRoot();
		for (const theme of ["iris", "aurora", "ember", "lime", "zinc", "iris"] as const) {
			root.ops.length = 0;
			setTheme(theme, root.el, storage);
			const expected =
				theme === "zinc" ? ["removeAttribute:data-theme"] : [`dataset.theme=${theme}`];
			expect(root.ops, theme).toEqual(expected);
		}
	});
});

describe("存储不可用与偏好接缝", () => {
	it("setItem 抛错时页面内仍切换成功、不抛错；getItem 抛错时回落 zinc", () => {
		const root = fakeRoot();
		const blocked = {
			getItem() {
				throw new Error("storage disabled");
			},
			setItem() {
				throw new Error("storage disabled");
			},
		};
		expect(() => setTheme("ember", root.el, blocked)).not.toThrow();
		expect(root.el.dataset.theme).toBe("ember");
		const reloaded = fakeRoot();
		expect(initTheme(reloaded.el, blocked)).toBe("zinc");
		expect("theme" in reloaded.el.dataset).toBe(false);
	});

	it("没有存储（undefined）时 setTheme 只作用于根元素并返回生效主题", () => {
		const root = fakeRoot();
		expect(setTheme("lime", root.el, undefined)).toBe("lime");
		expect(root.el.dataset.theme).toBe("lime");
	});

	it("没有 DOM（Node 环境）时 setTheme 不抛错，传入存储时照常写入", () => {
		expect(typeof document).toBe("undefined");
		const storage = memoryStorage();
		expect(setTheme("aurora", undefined, storage)).toBe("aurora");
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("aurora");
		expect(setTheme("bogus", undefined, storage)).toBe("zinc");
		expect(storage.data.get(THEME_STORAGE_KEY)).toBe("zinc");
	});

	it("偏好读写是独立接缝：换成账号偏好来源后 initTheme / setTheme 只走它，不再碰 localStorage 键", () => {
		const storage = memoryStorage({ [THEME_STORAGE_KEY]: "iris" });
		let stored: Theme = "lime";
		const writes: Theme[] = [];
		const restore = installThemePreference({
			read: () => stored,
			write: (theme) => {
				writes.push(theme);
				stored = theme;
				return true;
			},
		});
		try {
			const root = fakeRoot();
			expect(initTheme(root.el, storage)).toBe("lime");
			expect(root.el.dataset.theme).toBe("lime");
			expect(storage.data.get(THEME_STORAGE_KEY)).toBe("iris");
			expect(setTheme("ember", root.el, storage)).toBe("ember");
			expect(writes).toEqual(["ember"]);
			expect(stored).toBe("ember");
			expect(storage.data.get(THEME_STORAGE_KEY)).toBe("iris");
		} finally {
			restore();
		}
		// 换回来以后又读 localStorage 的 sfly.theme
		const root = fakeRoot();
		expect(initTheme(root.el, storage)).toBe("iris");
		expect(root.el.dataset.theme).toBe("iris");
	});
});

describe("订阅与跨标签页同步", () => {
	it("setTheme 通知订阅者，取消订阅后不再通知", () => {
		const storage = memoryStorage();
		const root = fakeRoot();
		const seen: Theme[] = [];
		const unsubscribe = subscribeTheme(() => seen.push(activeTheme(root.el)));
		setTheme("iris", root.el, storage);
		setTheme("lime", root.el, storage);
		unsubscribe();
		setTheme("ember", root.el, storage);
		expect(seen).toEqual(["iris", "lime"]);
	});

	it("别的标签页改了 sfly.theme：storage 事件套用新主题并通知订阅者；别的键忽略", () => {
		const storage = memoryStorage();
		const root = fakeRoot();
		const handlers = new Map<string, (event: { key: string | null }) => void>();
		const win = {
			addEventListener(type: string, handler: (event: { key: string | null }) => void) {
				handlers.set(type, handler);
			},
			removeEventListener(type: string) {
				handlers.delete(type);
			},
		};
		const stop = initThemeSync(root.el, storage, win);
		const seen: Theme[] = [];
		const unsubscribe = subscribeTheme(() => seen.push(activeTheme(root.el)));
		try {
			storage.data.set(THEME_STORAGE_KEY, "aurora");
			handlers.get("storage")?.({ key: THEME_STORAGE_KEY });
			expect(root.el.dataset.theme).toBe("aurora");
			expect(seen).toEqual(["aurora"]);

			storage.data.set(THEME_STORAGE_KEY, "ember");
			handlers.get("storage")?.({ key: "sfly.other" });
			expect(root.el.dataset.theme).toBe("aurora");
			expect(seen).toEqual(["aurora"]);

			// 存储被清空（key === null）：回到默认 zinc
			storage.data.clear();
			handlers.get("storage")?.({ key: null });
			expect(root.el.dataset.theme).toBeUndefined();
			expect(seen).toEqual(["aurora", "zinc"]);

			// 非法值（别的标签页写了脏数据）：回落 zinc
			storage.data.set(THEME_STORAGE_KEY, "iris");
			handlers.get("storage")?.({ key: THEME_STORAGE_KEY });
			expect(root.el.dataset.theme).toBe("iris");
			storage.data.set(THEME_STORAGE_KEY, "bogus");
			handlers.get("storage")?.({ key: THEME_STORAGE_KEY });
			expect(root.el.dataset.theme).toBeUndefined();
		} finally {
			unsubscribe();
			stop();
		}
		expect(handlers.has("storage")).toBe(false);
	});
});
