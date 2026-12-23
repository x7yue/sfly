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
