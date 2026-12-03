import {
	BookOpenIcon,
	BotIcon,
	BoxIcon,
	LayoutDashboardIcon,
	type LucideIcon,
	MessageSquareIcon,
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
		| "/p/$project/dashboard"
		| "/p/$project/orchestrations"
		| "/p/$project/runs"
		| "/p/$project/agents"
		| "/p/$project/packages"
		| "/p/$project/feishu-bots"
		| "/docs";
	label: string;
	icon: LucideIcon;
	shortcut: ShortcutId;
	/** 这个前缀下的页面也算这一项（侧边栏高亮）：会话页在 `/p/<项目>/sessions/` 下，属于项目首页的「助手」。 */
	nested?: string;
}

export const NAV_ITEMS: readonly NavItem[] = [
	{
		to: "/p/$project",
		label: PAGE.assistant,
		icon: MessageSquareIcon,
		shortcut: "go-assistant",
		nested: "sessions",
	},
	{
		to: "/p/$project/dashboard",
		label: PAGE.dashboard,
		icon: LayoutDashboardIcon,
		shortcut: "go-dashboard",
	},
	{
		to: "/p/$project/orchestrations",
		label: PAGE.scenarios,
		icon: WorkflowIcon,
		shortcut: "go-scenarios",
	},
	{ to: "/p/$project/runs", label: PAGE.runs, icon: PlayIcon, shortcut: "go-runs" },
	{ to: "/p/$project/agents", label: PAGE.agents, icon: ServerIcon, shortcut: "go-agents" },
	{ to: "/p/$project/packages", label: PAGE.packages, icon: BoxIcon, shortcut: "go-packages" },
	{
		to: "/p/$project/feishu-bots",
		label: PAGE.feishuBots,
		icon: BotIcon,
		shortcut: "go-feishu-bots",
	},
	{ to: "/docs", label: PAGE.docs, icon: BookOpenIcon, shortcut: "go-docs" },
];

/** 导航项的链接：项目下的页面带上项目（侧边栏、命令面板、跳转快捷键共用）。 */
export function navLink(item: NavItem, project: string) {
	return item.to === "/docs" ? { to: item.to } : { to: item.to, params: { project } };
}
