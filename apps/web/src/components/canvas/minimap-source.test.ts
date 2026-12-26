import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MINIMAP_SIZE } from "./geometry";
import * as minimap from "./minimap-state";

/** 去掉注释再找字面量：`#820` 这类 issue 编号在注释里，不是颜色。 */
function stripComments(source: string): string {
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const read = (name: string) =>
	stripComments(readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8"));

/** #1400：小地图用 CSS 变量，不在 JS 里写死颜色字面量。 */
describe("小地图颜色变量化（#1400）", () => {
	const files = ["minimap-state.ts", "MinimapAnnotations.tsx", "FlowCanvas.tsx"];

	for (const file of files) {
		it(`${file} 的代码里没有 hex / rgb / rgba 颜色字面量`, () => {
			const code = read(file);
			expect(code).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
			expect(code).not.toMatch(/\brgba?\s*\(/);
		});
	}

	it("小地图尺寸 160×104（#1400）", () => {
		expect(MINIMAP_SIZE).toEqual({ width: 160, height: 104 });
	});

	it("小地图的 token 用 var(--border-strong) / var(--primary) / var(--mini-view-fill)", () => {
		expect(minimap.MINIMAP_VIEWPORT_FILL).toBe("var(--mini-view-fill)");
		expect(minimap.MINIMAP_ACCENT).toBe("var(--primary)");
		expect(minimap.MINIMAP_SUBFLOW_STROKE).toBe("var(--border-strong)");
		const canvas = read("FlowCanvas.tsx");
		expect(canvas).toContain("MINIMAP_VIEWPORT_FILL");
		expect(canvas).toContain("MINIMAP_ACCENT");
		expect(canvas).not.toContain("renderMinimap");
		expect(canvas).not.toContain("glass-surface");
	});
});
