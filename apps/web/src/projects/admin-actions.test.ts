// 旧行：早先记下的「做了什么」在契约里删掉之后，`done` 是 NULL、`resource_kind` 仍是当时写下的文本（如 `session`）。
// 这些行照原文显示：接口和资源写出来，资源类别没见过的照原样，不链到已经没有的页面，也不崩。
import type { AdminActionView } from "@sfly/schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AdminActionTable } from "./admin-actions";

const oldRow = (kind: string): AdminActionView => ({
	id: "act-1",
	at: "2026-12-01T00:00:00.000Z",
	user: { login_name: "root", display_name: "维护者" },
	route: "POST /sessions/:id/messages",
	resource_kind: kind,
	resource_id: "ses-1",
	token_name: null,
	member_role: null,
	status: 201,
	done: null,
});

const render = (action: AdminActionView) =>
	renderToStaticMarkup(createElement(AdminActionTable, { project: "demo", actions: [action] }));

describe("平台管理员的操作：契约删掉之后留下的旧行", () => {
	it("resource_kind 是 session、done 为 NULL 的行照先前的说法显示，不崩", () => {
		const html = render(oldRow("session"));
		expect(html).toContain("会话");
		expect(html).toContain("ses-1");
		expect(html).not.toContain("href=");
	});

	it("没见过的类别照原样写出来", () => {
		expect(render(oldRow("mystery"))).toContain("mystery");
	});
});
