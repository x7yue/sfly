// 吊销确认弹窗（04-J）：真正的字段（前缀、范围、签发人/限定项目、最后使用），不编造受影响的集成；
// 默认焦点在「取消」，危险按钮「吊销令牌」是描边样式。
import { readFileSync } from "node:fs";
import type { TokenView } from "@sfly/schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buttonVariants } from "@/components/ui/button";
import { pickDialogInitialFocus } from "@/components/ui/dialog-focus";
import { RevokeTokenInfo } from "./dialogs";

const token = (overrides: Partial<TokenView> = {}): TokenView => ({
	id: "00000000-0000-4000-8000-000000000001",
	kind: "project",
	name: "ci-bot",
	prefix: "sfly_prj_abcd",
	scopes: ["read", "run"],
	project: "default",
	created_at: "2026-01-01T08:00:00Z",
	expires_at: "2026-04-01T08:00:00Z",
	revoked_at: null,
	last_used_at: null,
	issued_by: "管理员",
	current: false,
	...overrides,
});

const renderInfo = (
	value: TokenView,
	owner: { kind: "personal" } | { kind: "project"; project: string },
) => renderToStaticMarkup(createElement(RevokeTokenInfo, { owner, token: value }));

describe("吊销确认里的信息卡（04-J）", () => {
	it("项目令牌写前缀、范围、签发人和最后使用（没用过写「从未使用」）", () => {
		const html = renderInfo(token(), { kind: "project", project: "default" });
		expect(html).toContain("sfly_prj_abcd…");
		expect(html).toContain('data-slot="token-prefix"');
		expect(html).toContain("读");
		expect(html).toContain("运行");
		expect(html).toContain("签发人");
		expect(html).toContain("管理员");
		expect(html).toContain("最后使用");
		expect(html).toContain("从未使用");
		expect(html).not.toContain("限定项目");
	});

	it("个人令牌写限定项目，没用过时写「从未使用」，用过时写时间", () => {
		const unused = renderInfo(token({ kind: "personal", issued_by: null }), { kind: "personal" });
		expect(unused).toContain("限定项目");
		expect(unused).toContain("default");
		expect(unused).not.toContain("签发人");
		expect(unused).toContain("从未使用");
		const used = renderInfo(token({ last_used_at: "2026-02-03T04:05:00Z" }), {
			kind: "personal",
		});
		expect(used).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
		expect(used).not.toContain("从未使用");
	});

	it("不编造「受影响的 N 个集成」", () => {
		const html = renderInfo(token(), { kind: "project", project: "default" });
		expect(html).not.toContain("受影响");
		expect(html).not.toContain("集成");
	});
});

describe("吊销确认弹窗的按钮与焦点（04-J）", () => {
	it("取消在吊销令牌之前，默认焦点落在取消上；吊销令牌是描边 danger，不是实心红", () => {
		const source = readDialogSource();
		const footer = source.slice(source.lastIndexOf("<DialogFooter>"));
		expect(footer.indexOf("取消")).toBeGreaterThan(-1);
		expect(footer.indexOf("取消")).toBeLessThan(footer.indexOf("吊销令牌"));
		const cancelAt = footer.indexOf('<Button variant="ghost"');
		expect(footer.slice(cancelAt)).toMatch(/^<Button variant="ghost"[\s\S]*?>\s*取消/);
		expect(footer).toMatch(/<Button variant="danger"[^>]*>/);
		expect(source).not.toMatch(/\bbg-danger(?![\w-])/);
		const cancel = { getAttribute: (name: string) => (name === "data-variant" ? "ghost" : null) };
		const danger = { getAttribute: (name: string) => (name === "data-variant" ? "danger" : null) };
		expect(
			pickDialogInitialFocus({ querySelectorAll: () => [danger, cancel] } as unknown as ParentNode),
		).toBe(cancel);
	});

	it("danger 变体是透明底 + danger 描边（不用实心红），输入框带 esc 键帽提示", () => {
		const classes = buttonVariants({ variant: "danger" });
		expect(classes).toContain("bg-transparent");
		expect(classes).toContain("border-danger");
		expect(classes).not.toMatch(/(?:^|[\s:])bg-danger(?:$|[\s])/);
		const source = readDialogSource();
		expect(source).toContain('<KeyHint keys="Esc" />');
		expect(source).toContain("立即失效");
	});

	it("弹窗仍是 640 宽的玻璃模态（默认 DialogContent 是 glass-surface rounded-2xl），带图标气泡", () => {
		const source = readDialogSource();
		expect(source).toContain("w-[640px]");
		expect(source).toContain("bg-danger-bg");
		expect(source).toContain("TriangleAlertIcon");
	});
});

function readDialogSource(): string {
	return readFileSync(new URL("./dialogs.tsx", import.meta.url), "utf8");
}
