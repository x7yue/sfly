import type { Scope } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import type { ProjectScopes } from "#/lib/project";
import { canAdminAgents } from "./use-agent-admin";

describe("谁看得到 Agent 的管理操作（#492）", () => {
	it("页面所在的项目里的范围有「管理」才看得到：项目管理员（和平台管理员）有，编辑者、只读、不知道范围的没有", () => {
		const known = (scopes: Scope[]): ProjectScopes => ({ known: true, scopes });
		expect(
			canAdminAgents(known(["read", "run", "edit", "session_build", "publish", "manage"])),
		).toBe(true);
		expect(canAdminAgents(known(["read", "run", "edit", "session_build", "publish"]))).toBe(false);
		expect(canAdminAgents(known(["read"]))).toBe(false);
		for (const why of ["loading", "failed", "missing"] as const) {
			expect(canAdminAgents({ known: false, why }), why).toBe(false);
		}
	});
});
