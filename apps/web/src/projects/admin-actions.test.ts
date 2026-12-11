// 旧行：早先记下的「做了什么」在契约里删掉之后，`done` 是 NULL、`resource_kind` 仍是当时写下的文本（契约里已经没有的类别）。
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
	route: "POST /projects/demo/orchestrations/:id/archive",
	resource_kind: kind,
	resource_id: "orc-1",
	token_name: null,
	member_role: null,
	status: 201,
	done: null,
});

const render = (action: AdminActionView) =>
	renderToStaticMarkup(createElement(AdminActionTable, { project: "demo", actions: [action] }));

describe("平台管理员的操作：契约删掉之后留下的旧行", () => {
	it("没见过的类别照原样写出来", () => {
		expect(render(oldRow("mystery"))).toContain("mystery");
	});
});
