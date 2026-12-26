import { PAGE } from "#/lib/copy";
import type { ShortcutId } from "#/lib/shortcuts";
import {
	BookOpenIcon,
	BotIcon,
	type IconComponent,
	LayoutDashboardIcon,
	PackageIcon,
	PlayIcon,
	ServerIcon,
	WorkflowIcon,
} from "@/components/ui/icon";

/**
 * 外壳的主导航：侧边栏、命令面板的「跳转」分组、G 开头的跳转快捷键都从这里生成。
 * 新增一级页面时在这里加一项（并在 #/lib/shortcuts 登记跳转快捷键）。
 */
export interface NavItem {
	/** 项目下的页面都在 `/p/<项目>/…`（#499），去的是当前页面所在的项目（`navLink`）；文档不属于项目。 */
	to:
		| "/p/$project"
		| "/p/$project/orchestrations"
		| "/p/$project/runs"
		| "/p/$project/agents"
		| "/p/$project/packages"
		| "/p/$project/feishu-bots"
		| "/docs";
	/** 完整名称：页面标题、面包屑、无障碍名称、提示和命令面板里用它（D-08：侧栏短名，页面标题长名）。 */
	label: string;
	/** 侧边栏里显示的短名（Iris REFINED 的侧栏短名 / 04-A 画板）。 */
	short: string;
	icon: IconComponent;
	shortcut: ShortcutId;
}

/** 侧边栏的主导航（7 项：Iris 设计稿的 6 项 + 方案 A 放回主导航的「飞书机器人」，顺序固定）。 */
export const NAV_ITEMS: readonly NavItem[] = [
	{
		to: "/p/$project",
		label: PAGE.dashboard,
		short: "工作台",
		icon: LayoutDashboardIcon,
		shortcut: "go-dashboard",
	},
	{
		to: "/p/$project/orchestrations",
		label: PAGE.scenarios,
		short: "场景",
		icon: WorkflowIcon,
		shortcut: "go-scenarios",
	},
	{ to: "/p/$project/runs", label: PAGE.runs, short: "运行", icon: PlayIcon, shortcut: "go-runs" },
	{
		to: "/p/$project/agents",
		label: PAGE.agents,
		short: "Agent",
		icon: ServerIcon,
		shortcut: "go-agents",
	},
	{
		to: "/p/$project/packages",
		label: PAGE.packages,
		short: "节点包",
		icon: PackageIcon,
		shortcut: "go-packages",
	},
	{
		to: "/p/$project/feishu-bots",
		label: PAGE.feishuBots,
		short: "飞书机器人",
		icon: BotIcon,
		shortcut: "go-feishu-bots",
	},
	{ to: "/docs", label: PAGE.docs, short: "文档", icon: BookOpenIcon, shortcut: "go-docs" },
];

/**
 * 命令面板的「跳转」分组和跳转快捷键用的全部入口。
 * D-11 方案 A：飞书机器人放回主导航第 7 项（#1413），不再有暂不进侧栏的入口；保留下面的导出给命令面板和快捷键面板用。
 */
export const ALL_NAV_ITEMS: readonly NavItem[] = [...NAV_ITEMS];

/** 导航项的链接：项目下的页面带上项目（侧边栏、命令面板、跳转快捷键共用）。 */
export function navLink(item: NavItem, project: string) {
	return item.to === "/docs" ? { to: item.to } : { to: item.to, params: { project } };
}

/** 侧栏底部管理区里属于项目的两行入口（#1411 方案 A）：项目令牌、项目密钥；`useProjectPages` 没列出时是 undefined。 */
export interface ProjectAdminEntries {
	tokens?: { label: string; to: "/p/$project/tokens" };
	secrets?: { label: string; to: "/p/$project/secrets" };
}

export function projectAdminEntries(
	pages: readonly { to: string; label: string }[],
): ProjectAdminEntries {
	const tokens = pages.find((p) => p.to === "/p/$project/tokens");
	const secrets = pages.find((p) => p.to === "/p/$project/secrets");
	return {
		tokens: tokens ? { label: tokens.label, to: "/p/$project/tokens" } : undefined,
		secrets: secrets ? { label: secrets.label, to: "/p/$project/secrets" } : undefined,
	};
}
