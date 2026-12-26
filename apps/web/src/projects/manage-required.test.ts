// 没有「管理」范围时的说明卡（04-K）：680 宽居中说明卡，写明要什么权限，三条真的能去的入口；
// 不编造「申请访问权限」，不列任何令牌/密钥列表；路由在无权限时不发列表请求。
import { existsSync, readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
	Link: ({
		to,
		params,
		children,
		className,
	}: {
		to: string;
		params?: Record<string, string>;
		children?: React.ReactNode;
		className?: string;
	}) => {
		const href = to.replace(/\$project/g, params?.project ?? "");
		return createElement("a", { href, className }, children);
	},
	useParams: () => ({ project: "default" }),
}));

import { ManageRequiredCard } from "./manage-required";

const root = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

describe("无权限说明卡（04-K）", () => {
	const html = renderToStaticMarkup(
		createElement(ManageRequiredCard, {
			project: "default",
			what: "项目令牌",
			role: "editor",
		}),
	);

	it("区域名称沿用「查看和管理{what}要这个项目的「管理」范围」，标题说明仅项目管理员可见", () => {
		expect(html).toContain('aria-label="查看和管理项目令牌要这个项目的「管理」范围"');
		expect(html).toContain("项目令牌仅项目管理员可见");
	});

	it("写出当前角色和需要的范围，以及去项目设置找人", () => {
		expect(html).toContain("你当前角色是「编辑者」，查看和签发项目令牌需要「管理」范围。");
		expect(html).toContain("请这个项目的项目管理员操作；项目设置里列着成员和各自的角色。");
	});

	it("三条可达入口：工作台、场景编排、项目设置，链接都指向当前项目", () => {
		const hrefs = [...html.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]);
		expect(hrefs).toEqual(["/p/default", "/p/default/orchestrations", "/p/default/settings"]);
		expect(html).toContain("工作台");
		expect(html).toContain("场景编排");
		expect(html).toContain("项目设置");
		expect(html).toContain("查看现在在跑什么、哪里失败");
		expect(html).toContain("查看成员和各自的角色，找到项目管理员");
	});

	it("没有「申请访问权限」，不编造按钮", () => {
		expect(html).not.toContain("申请访问权限");
		expect(html).not.toContain("重试");
	});

	it("不知道角色时不写「你当前角色是」，仍写出需要「管理」范围；项目密钥用「设置」", () => {
		const secrets = renderToStaticMarkup(
			createElement(ManageRequiredCard, { project: "demo", what: "项目密钥", role: null }),
		);
		expect(secrets).not.toContain("你当前角色是");
		expect(secrets).toContain("查看和设置项目密钥需要这个项目的「管理」范围。");
		expect(secrets).toContain("/p/demo/settings");
	});

	it("卡片在 680 宽以内居中（max-w-[680px]），入口行高 56（h-14）", () => {
		expect(html).toContain("max-w-[680px]");
		expect(html).toContain("h-14");
	});
});

describe("无权限态不显示提示条，页头没有悬空的「个加密参数」（11-A4）", () => {
	it("令牌页：blocked 为真时不渲染说明条（Banner info），说明条只在有列表时出现", () => {
		const source = read("src/tokens/TokensPanel.tsx");
		expect(source).toMatch(
			/\{!blocked && \(\s*<Banner tone="info" title="令牌说明" className="mb-3">/,
		);
		expect(source.match(/<Banner\b/g)).toHaveLength(1);
		expect(source).toContain("blockedAction");
	});

	it("项目密钥页：denied 时不渲染说明条（Banner info），页头 description 不用残缺量词，denied 时省略", () => {
		const source = read("src/routes/p/$project/_shell/secrets.tsx");
		expect(source).toMatch(
			/\{access !== "denied" && \(\s*<Banner tone="info" title="项目密钥说明" className="mb-3">/,
		);
		expect(source.match(/<Banner\b/g)).toHaveLength(1);
		expect(source).toContain(
			'description={access === "denied" ? undefined : "加密参数 · 供运行预设引用"}',
		);
		expect(source).not.toContain('description="个');
	});
});

describe("没有「管理」范围时不读列表（#1075）", () => {
	for (const file of [
		"src/routes/p/$project/_shell/tokens.tsx",
		"src/routes/p/$project/_shell/secrets.tsx",
	]) {
		it(`${file}：查询只在 access === "allowed" 时启用，denied 时显示无权限卡`, () => {
			expect(existsSync(new URL(file, root))).toBe(true);
			const source = read(file);
			expect(source).toContain('enabled: access === "allowed"');
			expect(source).toContain("<ManageRequired");
		});
	}
});
