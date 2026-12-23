import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = readFileSync(fileURLToPath(new URL("./RunState.tsx", import.meta.url)), "utf8");

/**
 * 区域标题行右边的运行状态（regionMeta）和标题行共用 ZOOM_TEXT_12 的字号，行高也要跟着字号（leading-none）。
 * StatusPill 自带 text-caption 的固定 1rem 行高：缩小时行盒比标题行高，SubflowRegions 按 fontPx 算的让位就不准，
 * 卡片标签会贴到状态下面不足 TAG_MIN_GAP（CI 1280×800 量到 3.438px）。
 */
describe("子流程区域标题的运行状态行高随缩放", () => {
	it("regionMeta 的 StatusPill 带 leading-none", () => {
		const meta = source.slice(source.indexOf("regionMeta:"), source.indexOf("regionMeta:") + 900);
		expect(meta).toMatch(/<StatusPill[^>]*className=\{[^}]*ZOOM_TEXT_12[^}]*leading-none[^}]*\}/);
	});
});

/**
 * 区域标题行右侧的容器（SubflowRegions 的 span.ml-auto）必须是 flex 容器：行内子元素（regionMeta 的 inline-flex）
 * 按基线排在行盒里，状态点的底边比行盒的 descent 低，行盒比 fontPx 高约 1.4 世界像素，让位公式按 fontPx 算就会少让，
 * 缩放到标签刚可见的一档时标签贴到状态下面（CI 1280×800 量到 3.438px）。做成 flex 后高度等于子项高度（= fontPx）。
 */
describe("子流程区域标题右侧容器不按行盒撑高", () => {
	it("SubflowRegions 的 span.ml-auto 是 flex items-center", () => {
		const regions = readFileSync(
			fileURLToPath(new URL("../../components/canvas/SubflowRegions.tsx", import.meta.url)),
			"utf8",
		);
		expect(regions).toMatch(/ml-auto flex min-w-0 shrink-100 items-center truncate/);
	});
});
