import type { Scope } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { canAdminAgents } from "./use-agent-admin";

describe("谁看得到 Agent 的管理操作（#492）", () => {
	it("页面所在的项目里的范围有「管理」才看得到：项目管理员（和平台管理员）有，编辑者、只读、还没取到范围的没有", () => {
		const all: Scope[] = ["read", "run", "edit", "session_build", "publish", "manage"];
		expect(canAdminAgents(all)).toBe(true);
		expect(canAdminAgents(["read", "run", "edit", "session_build", "publish"])).toBe(false);
		expect(canAdminAgents(["read"])).toBe(false);
		expect(canAdminAgents([])).toBe(false);
	});
});
