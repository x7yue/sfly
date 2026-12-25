import { SCOPES } from "@sfly/schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AccountCards } from "#/users/AccountCards";
import { ProjectRoleCards } from "./RoleCards";
import {
	countPlatformUsers,
	countProjectRoles,
	PLATFORM_ACCOUNT_CARDS,
	PLATFORM_ROLE_PILL,
	PROJECT_ROLE_CARD_LIST,
	PROJECT_ROLE_PILL,
	PROJECT_ROLE_SCOPES,
	PROJECT_SCOPE_ROWS,
	platformRoleKey,
	platformRoleLabel,
	ROLE_PILL_BASE,
	roleAllowsScope,
	roleScopesMatchSchema,
} from "./role-access";

/**
 * #1410（10-A1 / 10-A2，ADR 0029）：角色权限卡和平台账号说明卡说的范围、人数、样式与 ADR 一致。
 */
describe("角色范围与 ADR 0029 一致", () => {
	it("只读只有读；编辑者多运行、编辑、发布但没有管理；项目管理员五项全有", () => {
		expect(PROJECT_ROLE_SCOPES.read_only).toEqual(["read"]);
		expect(PROJECT_ROLE_SCOPES.editor).toEqual(["read", "run", "edit", "publish"]);
		expect(PROJECT_ROLE_SCOPES.project_admin).toEqual(["read", "run", "edit", "publish", "manage"]);
		expect(roleScopesMatchSchema()).toBe(true);
	});

	it("五行范围按读、运行、编辑、发布、管理的顺序，每个角色逐行判定", () => {
		expect(PROJECT_SCOPE_ROWS.map((row) => row.scope)).toEqual([
			"read",
			"run",
			"edit",
			"publish",
			"manage",
		]);
		expect(PROJECT_SCOPE_ROWS.map((row) => row.label)).toEqual([
			"读",
			"运行",
			"编辑",
			"发布",
			"管理",
		]);
		for (const role of ["read_only", "editor", "project_admin"] as const) {
			for (const scope of SCOPES) {
				expect(roleAllowsScope(role, scope)).toBe(PROJECT_ROLE_SCOPES[role].includes(scope));
			}
		}
		expect(roleAllowsScope("read_only", "read")).toBe(true);
		expect(roleAllowsScope("read_only", "run")).toBe(false);
		expect(roleAllowsScope("editor", "publish")).toBe(true);
		expect(roleAllowsScope("editor", "manage")).toBe(false);
		expect(roleAllowsScope("project_admin", "manage")).toBe(true);
	});

	it("角色胶囊三档样式不同：管理员选中底、编辑者 muted、只读描边", () => {
		expect(ROLE_PILL_BASE).toContain("rounded-full");
		expect(PROJECT_ROLE_PILL.project_admin).toBe("bg-selection text-(--primary)");
		expect(PROJECT_ROLE_PILL.editor).toBe("bg-muted text-foreground");
		expect(PROJECT_ROLE_PILL.read_only).toBe("border border-border bg-secondary text-ink-subtle");
		expect(new Set(Object.values(PROJECT_ROLE_PILL)).size).toBe(3);
	});

	it("平台账号只有两档：平台管理员和普通用户", () => {
		expect(platformRoleKey(true)).toBe("admin");
		expect(platformRoleKey(false)).toBe("regular");
		expect(platformRoleLabel(true)).toBe("平台管理员");
		expect(platformRoleLabel(false)).toBe("普通用户");
		expect(PLATFORM_ROLE_PILL).toEqual({
			admin: "bg-selection text-(--primary)",
			regular: "bg-muted text-foreground",
		});
	});

	it("人数统计包含已停用的成员和账号，并与列表一致", () => {
		const counts = countProjectRoles([
			{ role: "project_admin" },
			{ role: "editor" },
			{ role: "editor" },
			{ role: "read_only" },
		]);
		expect(counts).toEqual({ project_admin: 1, editor: 2, read_only: 1 });
		expect(countProjectRoles([])).toEqual({ project_admin: 0, editor: 0, read_only: 0 });
		const platform = countPlatformUsers([
			{ is_platform_admin: true },
			{ is_platform_admin: false },
			{ is_platform_admin: false },
		]);
		expect(platform).toEqual({ admin: 1, regular: 2 });
	});

	it("两张平台账号说明卡：平台管理员四条都成立，普通用户两条不允许、两条说明", () => {
		expect(PLATFORM_ACCOUNT_CARDS.map((card) => card.key)).toEqual(["admin", "regular"]);
		expect(PLATFORM_ACCOUNT_CARDS[0]?.title).toBe("平台管理员");
		expect(PLATFORM_ACCOUNT_CARDS[0]?.bullets.map((b) => b.allowed)).toEqual([
			true,
			true,
			true,
			true,
		]);
		expect(PLATFORM_ACCOUNT_CARDS[1]?.title).toBe("普通用户");
		expect(PLATFORM_ACCOUNT_CARDS[1]?.bullets.map((b) => b.allowed)).toEqual([
			true,
			true,
			false,
			false,
		]);
	});
});

describe("角色卡与账号说明卡的渲染", () => {
	it("三张角色卡：标题胶囊、人数、五行 ✓/× 与颜色", () => {
		const html = renderToStaticMarkup(
			createElement(ProjectRoleCards, { counts: { project_admin: 1, editor: 2, read_only: 3 } }),
		);
		expect(html).toContain('data-slot="role-cards"');
		expect(html.match(/data-role="/g)?.length).toBe(3);
		for (const card of PROJECT_ROLE_CARD_LIST) {
			expect(html).toContain(`data-role="${card.role}"`);
			expect(html).toContain(card.description);
		}
		expect(html).toContain("1 人");
		expect(html).toContain("2 人");
		expect(html).toContain("3 人");
		expect(html.match(/data-scope="/g)?.length).toBe(15);
		expect(html.match(/data-allowed="true"/g)?.length).toBe(10);
		expect(html.match(/data-allowed="false"/g)?.length).toBe(5);
		expect(html).toContain("text-(--ok)");
		// 只读卡：管理一行是否定配色
		const readOnlyCard = html.slice(html.indexOf('data-role="read_only"'));
		expect(readOnlyCard).toContain('data-scope="manage" data-allowed="false"');
		expect(readOnlyCard).toContain("成员、令牌与项目密钥");
	});

	it("两张平台账号说明卡：人数、说明与 ✓/× 列表", () => {
		const html = renderToStaticMarkup(
			createElement(AccountCards, { counts: { admin: 1, regular: 4 } }),
		);
		expect(html).toContain('data-slot="account-cards"');
		expect(html.match(/data-account-role="/g)?.length).toBe(2);
		expect(html).toContain("1 人");
		expect(html).toContain("4 人");
		expect(html).toContain("建项目；维护公共项目（发布标准节点包）");
		expect(html).toContain("看不到「用户管理」，直接打开 /admin/users 只看到「没有权限」");
		expect(html.match(/data-allowed="true"/g)?.length).toBe(6);
		expect(html.match(/data-allowed="false"/g)?.length).toBe(2);
		expect(html).toContain("text-(--ok)");
	});
});
