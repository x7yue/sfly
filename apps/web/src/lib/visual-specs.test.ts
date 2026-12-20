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
		expect(config).toContain('["**/visual*.spec.ts"]');
		expect(config).toContain("PENDING_VISUAL.map((name) => `**/${name}.spec.ts`)");
	});

	it("截图迁移过渡名单（PENDING_VISUAL，按 #1418）里的名字都是现有的 visual spec，且不重复", () => {
		const config = readFileSync(join(root, "playwright.config.ts"), "utf8");
		const block = /PENDING_VISUAL\s*=\s*\[([\s\S]*?)\]\s*as const/.exec(config)?.[1];
		expect(block, "playwright.config.ts 里应有 PENDING_VISUAL 列表").toBeTruthy();
		const names = [...(block ?? "").matchAll(/"([\w-]+)"/g)].map((m) => m[1] as string);
		expect(names.length).toBeGreaterThan(0);
		expect(new Set(names).size).toBe(names.length);
		for (const name of names) {
			expect(name).toMatch(/^visual-/);
			expect(readdirSync(e2e), `${name}.spec.ts 不存在`).toContain(`${name}.spec.ts`);
		}
	});
});
