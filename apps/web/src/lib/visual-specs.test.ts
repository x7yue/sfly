// 视觉基线只在 Playwright 官方镜像里比对（`playwright.config.ts`）：普通模式按命名约定跳过以 visual 开头的 spec。
// 这里守住约定的两头：截图比对只写在以 visual 开头的 spec 里，普通模式跳过的就是这一类文件，拆出新的视觉 spec 不用改配置。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..");
const e2e = join(root, "e2e");

describe("视觉用例的命名约定", () => {
	it("截图比对（toHaveScreenshot）只出现在以 visual 开头的 spec 里", () => {
		const withScreenshots = readdirSync(e2e)
			.filter((name) => name.endsWith(".ts"))
			.filter((name) => readFileSync(join(e2e, name), "utf8").includes("toHaveScreenshot("));
		expect(withScreenshots.length).toBeGreaterThan(0);
		expect(withScreenshots.filter((name) => !name.startsWith("visual"))).toEqual([]);
	});

	it("普通模式按这个约定跳过：testIgnore 是 visual*.spec.ts，不是某一个文件名", () => {
		const config = readFileSync(join(root, "playwright.config.ts"), "utf8");
		expect(config).toContain('testIgnore: visual ? [] : ["**/visual*.spec.ts"]');
	});

	// 不止是命名：Chromium 默认按 CPU 指令集在运行时挑 Skia 的 SIMD 实现，同一份 DOM 在不同机型的 CI runner 上
	// 会把 50% 缩放下 1px 连线的抗锯齿边缘取整成不同覆盖度（#1419：editor-run-state-stopped.png 差 17 个像素）。
	// 配置里必须关掉运行时分发，让 arm64 本机与各种 x86_64 runner 走同一条栅格路径；这条不能靠改阈值绕过。
	it("Chromium 固定 Skia 栅格路径，不按 runner 的指令集分发", async () => {
		const { default: config } = await import("../../playwright.config");
		const args = config.use?.launchOptions?.args ?? [];
		expect(args).toContain("--disable-skia-runtime-opts");
	});
});
