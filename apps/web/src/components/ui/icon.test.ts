import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	BracesIcon,
	ICON_STROKE,
	type IconComponent,
	LOOPING_ICON_NAMES,
	SearchIcon,
	WorkflowIcon,
} from "./icon";

const html = (icon: IconComponent, props: Parameters<IconComponent>[0] = {}) =>
	renderToStaticMarkup(createElement(icon, props));

describe("图标入口 components/ui/icon.tsx", () => {
	it("默认 16px、线宽 2、线稿、对读屏隐藏", () => {
		const out = html(SearchIcon);
		expect(out).toContain('width="16" height="16"');
		expect(out).toContain("kubai-line");
		expect(out).toContain(`stroke-width="${ICON_STROKE}"`);
		expect(out).toContain('aria-hidden="true"');
		expect(out).not.toContain("role=");
	});

	it("className 与 data-* 透传到 svg", () => {
		const out = html(SearchIcon, { className: "size-5 text-ok", "data-x": "1" } as never);
		expect(out).toMatch(/class="[^"]*kubai-line[^"]* size-5 text-ok"/);
		expect(out).toContain('data-x="1"');
	});

	it.each([
		"label",
		"aria-label",
		"title",
	])("%s 是可读名称：role=img + <title>，不再隐藏", (prop) => {
		const out = html(BracesIcon, { [prop]: "插入引用" });
		expect(out).toContain('role="img"');
		expect(out).toContain("<title>插入引用</title>");
		expect(out).not.toContain("aria-hidden");
	});

	it("写了 aria-hidden 就隐藏；同时给 title 时只剩悬停说明", () => {
		for (const hidden of [true, "true"] as const) {
			const out = html(SearchIcon, { "aria-hidden": hidden, title: "说明" });
			expect(out).toContain('aria-hidden="true"');
			expect(out).toContain("<title>说明</title>");
			expect(out).not.toContain("role=");
		}
	});

	it("循环图标的登记用的是 Kubai 的 slug", () => {
		expect([...LOOPING_ICON_NAMES].sort()).toEqual([
			"keyboard",
			"more-horizontal",
			"palette",
			"server",
			"workflow",
		]);
		expect(html(WorkflowIcon, { trigger: "auto" })).toContain("kubai-icon-workflow");
	});
});
