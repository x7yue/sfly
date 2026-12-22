import {
	BookOpenIcon,
	BotIcon,
	BoxIcon,
	LayoutDashboardIcon,
	type LucideIcon,
	PlayIcon,
	ServerIcon,
	WorkflowIcon,
} from "lucide-react";
import { PAGE } from "#/lib/copy";
import type { ShortcutId } from "#/lib/shortcuts";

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
	icon: LucideIcon;
	shortcut: ShortcutId;
}

/** 侧边栏的主导航（Iris 设计稿的 6 项，顺序固定）。 */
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
		icon: BoxIcon,
		shortcut: "go-packages",
	},
	{ to: "/docs", label: PAGE.docs, short: "文档", icon: BookOpenIcon, shortcut: "go-docs" },
];

/**
 * 设计稿 11 页 IA 里没有、但页面还在的入口（D-11 默认：先保留，不放进侧栏）：只在命令面板的「跳转」分组和 G 开头的快捷键里有。
 * 侧栏回到 6 项是设计稿定的；这些页面（#1402 起之外）由各自的迁移决定去留。
 */
const PARKED_NAV_ITEMS: readonly NavItem[] = [
	{
		to: "/p/$project/feishu-bots",
		label: PAGE.feishuBots,
		short: "飞书机器人",
		icon: BotIcon,
		shortcut: "go-feishu-bots",
	},
];

/** 命令面板的「跳转」分组和跳转快捷键用的全部入口（主导航 + 暂不进侧栏的）。 */
export const ALL_NAV_ITEMS: readonly NavItem[] = [...NAV_ITEMS, ...PARKED_NAV_ITEMS];

/** 导航项的链接：项目下的页面带上项目（侧边栏、命令面板、跳转快捷键共用）。 */
export function navLink(item: NavItem, project: string) {
	return item.to === "/docs" ? { to: item.to } : { to: item.to, params: { project } };
}
