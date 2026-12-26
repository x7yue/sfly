import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cn } from "./cn";

/**
 * `cn` 必须认识设计体系的十档字号（docs/design/iris/M4-spec/SPEC.md 的 3.2）与 tracking-title。
 * 漏掉一档时，`cn("text-<档> text-fg-1")` 会把字号当成文字颜色和后面的颜色合并掉（#1396 的 e2e 里发现）。
 */
const appCss = readFileSync(join(import.meta.dirname, "..", "styles", "app.css"), "utf8");
const scale = [...appCss.matchAll(/^\s*--text-([a-z]+(?:-[a-z]+)*)\s*:/gm)].map(
	(m) => m[1] as string,
);

describe("cn：字号档位与字距的合并", () => {
	it("app.css 的十档字号逐个都能和颜色类共存", () => {
		expect(scale.sort()).toEqual(
			[
				"caption",
				"meta",
				"mono",
				"mono-sm",
				"body",
				"body-strong",
				"lead",
				"section",
				"title",
				"hero",
			].sort(),
		);
		for (const name of scale) {
			expect(cn(`text-${name}`, "text-fg-1"), name).toBe(`text-${name} text-fg-1`);
			expect(cn("text-fg-2", `text-${name}`), name).toBe(`text-fg-2 text-${name}`);
			expect(cn("hover:text-fg-1", `text-${name}`), name).toBe(`hover:text-fg-1 text-${name}`);
		}
	});

	it("后写的字号档覆盖先写的（条件类也一样生效）", () => {
		expect(cn("text-caption text-meta")).toBe("text-meta");
		expect(cn("text-meta", false && "text-caption")).toBe("text-meta");
		expect(cn("text-body-strong", "text-fg-1", "text-lead")).toBe("text-fg-1 text-lead");
	});

	it("tracking-title 是字距类，和字号、颜色互不覆盖", () => {
		expect(cn("text-title", "tracking-title", "text-fg-1")).toBe(
			"text-title tracking-title text-fg-1",
		);
		expect(cn("tracking-normal", "tracking-title")).toBe("tracking-title");
	});
});
