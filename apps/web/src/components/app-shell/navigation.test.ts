import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ALL_NAV_ITEMS, NAV_ITEMS, projectAdminEntries } from "./navigation";

const shell = readFileSync(fileURLToPath(new URL("./AppShell.tsx", import.meta.url)), "utf8");

describe("侧栏主导航（#1413 D-11 方案 A）", () => {
	it("7 项，顺序固定，飞书机器人在节点包之后、文档之前", () => {
		expect(NAV_ITEMS.map((i) => i.to)).toEqual([
			"/p/$project",
			"/p/$project/orchestrations",
			"/p/$project/runs",
			"/p/$project/agents",
			"/p/$project/packages",
			"/p/$project/feishu-bots",
			"/docs",
		]);
		expect(NAV_ITEMS.map((i) => i.short)).toEqual([
			"工作台",
			"场景",
			"运行",
			"Agent",
			"节点包",
			"飞书机器人",
			"文档",
		]);
		const feishu = NAV_ITEMS.find((i) => i.to === "/p/$project/feishu-bots");
		expect(feishu).toMatchObject({
			label: "飞书机器人",
			short: "飞书机器人",
			shortcut: "go-feishu-bots",
		});
		const packages = NAV_ITEMS.findIndex((i) => i.to === "/p/$project/packages");
		const docs = NAV_ITEMS.findIndex((i) => i.to === "/docs");
		const bots = NAV_ITEMS.findIndex((i) => i.to === "/p/$project/feishu-bots");
		expect(packages).toBeLessThan(bots);
		expect(bots).toBeLessThan(docs);
	});

	it("命令面板和快捷键面板用的全部入口就是主导航（没有暂不进侧栏的项）", () => {
		expect(ALL_NAV_ITEMS).toEqual(NAV_ITEMS);
		expect(ALL_NAV_ITEMS).toHaveLength(7);
	});
});

describe("侧栏底部项目管理员入口（#1411 方案 A）", () => {
	it("有管理范围时列出项目令牌和项目密钥", () => {
		expect(
			projectAdminEntries([
				{ to: "/p/$project/settings", label: "项目设置" },
				{ to: "/p/$project/tokens", label: "项目令牌" },
				{ to: "/p/$project/secrets", label: "项目密钥" },
			]),
		).toEqual({
			tokens: { to: "/p/$project/tokens", label: "项目令牌" },
			secrets: { to: "/p/$project/secrets", label: "项目密钥" },
		});
	});

	it("没有管理范围时一个也不列（只有设置页，或者还不知道是谁）", () => {
		expect(projectAdminEntries([{ to: "/p/$project/settings", label: "项目设置" }])).toEqual({
			tokens: undefined,
			secrets: undefined,
		});
		expect(projectAdminEntries([])).toEqual({ tokens: undefined, secrets: undefined });
	});

	it("AppShell 的底部管理区由 useProjectPages 门控：项目令牌、项目密钥与用户管理并列", () => {
		expect(shell).toContain("projectAdminEntries(useProjectPages(project))");
		expect(shell).toMatch(
			/\{tokens && \([\s\S]{0,400}to="\/p\/\$project\/tokens"[\s\S]{0,400}项目令牌/,
		);
		expect(shell).toMatch(
			/\{secrets && \([\s\S]{0,400}to="\/p\/\$project\/secrets"[\s\S]{0,400}项目密钥/,
		);
		expect(shell.indexOf('label="用户管理"')).toBeLessThan(shell.indexOf('label="项目令牌"'));
		expect(shell.indexOf('label="项目令牌"')).toBeLessThan(shell.indexOf('label="项目密钥"'));
		expect(shell.indexOf('label="项目密钥"')).toBeLessThan(shell.indexOf("hasAdminRows &&"));
		expect(shell).not.toContain("PARKED_NAV_ITEMS");
	});
});
