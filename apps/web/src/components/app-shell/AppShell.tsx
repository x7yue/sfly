import { agentsApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { Link, useMatches } from "@tanstack/react-router";
import { createContext, useContext, useState } from "react";
import { agentCounts } from "#/agents/agent-status";
import { AccountMenu } from "#/components/account/AccountMenu";
import { OriginNotice } from "#/components/account/OriginNotice";
import { ProjectSwitcher } from "#/components/projects/ProjectSwitcher";
import { useProjectPages } from "#/components/projects/project-pages";
import { MemberText } from "#/components/untrusted-text";
import { apiQuery } from "#/lib/api";
import { cn } from "#/lib/cn";
import { useIdentity } from "#/lib/identity";
import { BACKGROUND_POLL_MS } from "#/lib/polling";
import { useProject, useProjects } from "#/lib/project";
import { shortcutText } from "#/lib/shortcuts";
import { useMediaQuery } from "#/lib/use-media-query";
import {
	LockKeyholeIcon,
	PanelLeftCloseIcon,
	PanelLeftOpenIcon,
	SearchIcon,
	TicketIcon,
	UsersIcon,
} from "@/components/ui/icon";
import { Kbd } from "@/components/ui/kbd";
import { RowButton } from "@/components/ui/row-button";
import { Separator } from "@/components/ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { MutedAvatarStack } from "./MutedAvatarStack";
import { NAV_ITEMS, type NavItem, navLink, projectAdminEntries } from "./navigation";
import { useOverlays } from "./overlays";
import { toggleSidebar, useSidebarCollapsed } from "./sidebar-state";

/** 画布变体的顶栏插槽：编排画布把自己的顶部控件 portal 进来（没有外壳时是 null）。 */
const CanvasTopbarContext = createContext<HTMLElement | null>(null);

/** 画布顶部控件的落点（壳层顶栏里的插槽）；不在画布变体的壳层里时是 null。 */
export const useCanvasTopbar = () => useContext(CanvasTopbarContext);

export type ShellVariant = "default" | "canvas";

/**
 * 中后台外壳（docs/DESIGN-SYSTEM.md §3.4 方向 A · Inset Recessed Workspace，1920×1080 基准）：
 * - 窗口沉底 --background（#08090B）；左侧 240 宽（<1320px 自动收起为 64 图标轨）无边框无投影的侧栏。
 * - 8px 外留白（p-2）里是一张 #0E1116（--card）独立内嵌主画板：16px 圆角（rounded-lg）+ 1px --border + 单行融合 56px 顶栏
 *   （h-(--shell-topbar)，面包屑 + 右侧成员头像；底边 1px --border 与内容分隔）。
 * - 主导航 7 项用短名（无障碍名称和悬停提示用页面长名，飞书机器人是第 7 项）；底部依次是命令面板、管理员入口（用户管理 / 项目令牌 / 项目密钥）、用户区与折叠按钮。
 * - 视口窄于 1320（`max-width: 1319px`）时自动收成一列图标，不产生横向滚动。
 * - `variant="canvas"` 给编排画布与运行监控：顶栏让出中间一段插槽放画布控件（data-canvas-topbar-slot），
 *   内容区换成不滚动的画布凹槽（data-canvas-well，--surface-inset），画布里的面板相对凹槽定位。
 * - 面包屑来自各路由的 `staticData.crumb`，最前面是当前项目名。
 */
export function AppShell({
	children,
	variant = "default",
}: {
	children: React.ReactNode;
	variant?: ShellVariant;
}) {
	const persisted = useSidebarCollapsed();
	const narrow = useMediaQuery("(max-width: 1319px)");
	const collapsed = persisted || narrow;
	const identity = useIdentity();
	const canvas = variant === "canvas";
	const [topbarSlot, setTopbarSlot] = useState<HTMLElement | null>(null);
	return (
		<CanvasTopbarContext.Provider value={canvas ? topbarSlot : null}>
			<div className="fixed inset-0 flex gap-2 bg-background p-2">
				<Sidebar collapsed={collapsed} />
				<div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card">
					{canvas ? <CanvasTopbar slotRef={setTopbarSlot} /> : <Topbar />}
					{/* 只有登录着的人受影响（写请求靠登录 Cookie，地址对不上被当作没登录）；还不知道有没有登录时不提示。 */}
					{/* 画布凹槽的几何固定（顶栏下就是凹槽），不在这里插提示条。 */}
					{identity.status === "user" && !canvas && (
						<div className="flex-none px-6 pt-4">
							<OriginNotice />
						</div>
					)}
					{/* 滚动条槽始终预留：页面之间有没有滚动条，内容宽度和右上角的按钮都不跳 */}
					{/* 不加 tabIndex：点空白处焦点落在 body 上，焦点找回（useFocusRecovery）才分得清「用户点了空白」和「元素被移走」。 */}
					{canvas ? (
						<main
							id="main"
							data-canvas-well=""
							className="relative min-h-0 flex-1 overflow-hidden bg-surface-inset"
						>
							{children}
						</main>
					) : (
						<main id="main" className="min-h-0 flex-1 overflow-auto [scrollbar-gutter:stable]">
							{children}
						</main>
					)}
				</div>
			</div>
		</CanvasTopbarContext.Provider>
	);
}

/** 画布变体的顶栏：融合在主画板顶部的 56 高一行；中间是画布顶部控件的插槽（左侧返回 / 名称，右侧保存 / 模式 / 运行）。 */
function CanvasTopbar({ slotRef }: { slotRef: (el: HTMLDivElement | null) => void }) {
	return (
		<header
			data-slot="canvas-topbar"
			className="flex h-(--shell-topbar) flex-none items-center gap-3 border-b border-border px-4"
		>
			<div
				ref={slotRef}
				data-canvas-topbar-slot=""
				className="flex min-w-0 flex-1 items-center gap-3"
			/>
		</header>
	);
}

/**
 * 侧边栏里的一行（主导航、底部入口共用）：展开时 36 高（h-9）r-sm 4（侧栏 r-lg 16 − 内边距 12 = 4），收起时 36×36 居中只留图标。
 * 当前页：--selection 底 + 500 字重 + 图标 --primary。
 */
const rowClass = (collapsed: boolean, compact: boolean) =>
	cn(
		"relative flex w-full cursor-pointer items-center whitespace-nowrap no-underline transition-colors",
		compact
			? "h-8 gap-2 rounded-sm px-3 text-meta text-ink-subtle [&_svg]:size-4 [&_svg]:flex-none [&_svg]:text-muted-foreground"
			: "h-9 gap-2 rounded-sm px-3 text-body text-ink-subtle [&_svg]:size-4 [&_svg]:flex-none [&_svg]:text-muted-foreground",
		"hover:bg-accent hover:text-foreground",
		"aria-[current=page]:bg-selection aria-[current=page]:font-medium aria-[current=page]:text-foreground aria-[current=page]:[&_svg]:text-primary",
		collapsed && "w-9 justify-center self-center px-0",
	);

function Sidebar({ collapsed }: { collapsed: boolean }) {
	const project = useProject();
	const identity = useIdentity();
	const { open } = useOverlays();
	const agents = useQuery({
		...apiQuery(agentsApi.list, { params: { project } }),
		refetchInterval: BACKGROUND_POLL_MS,
	});
	// 在线 / 总数，口径和控制台 Agent 面板的标题一样：已停用的不算在总数里（`agentCounts`）。
	const { online, enabled } = agentCounts(agents.data?.agents ?? []);
	const counts: Partial<Record<NavItem["to"], { text: string }>> = {
		"/p/$project/agents":
			agents.data && agents.data.agents.length > 0 ? { text: `${online}/${enabled}` } : undefined,
	};
	const platformAdmin = identity.status === "user" && identity.user.is_platform_admin;
	// 项目令牌、项目密钥只给这个项目里有「管理」范围的人（#1411 方案 A）：没有管理范围时 useProjectPages 不列出它们。
	const { tokens, secrets } = projectAdminEntries(useProjectPages(project));
	const hasAdminRows = platformAdmin || tokens !== undefined || secrets !== undefined;

	return (
		<aside
			aria-label="侧边栏"
			data-collapsed={collapsed || undefined}
			className={cn(
				"flex flex-none flex-col overflow-hidden rounded-lg px-3 py-3",
				collapsed ? "w-(--shell-rail)" : "w-(--shell-sidebar)",
			)}
		>
			<div className={cn("mb-3 flex items-center", collapsed && "justify-center")}>
				{identity.status === "user" && <ProjectSwitcher collapsed={collapsed} />}
			</div>
			<nav aria-label="主导航" className="flex flex-col gap-1">
				{NAV_ITEMS.map((item) => {
					const count = counts[item.to];
					return (
						<SidebarItem key={item.to} collapsed={collapsed} label={item.label}>
							<Link
								{...navLink(item, project)}
								activeOptions={{ exact: item.to === "/p/$project" }}
								aria-label={item.label}
								className={rowClass(collapsed, false)}
								activeProps={{ "aria-current": "page" }}
							>
								<item.icon aria-hidden />
								<span className={cn("truncate", collapsed && "sr-only")}>{item.short}</span>
								{!collapsed && count && (
									<span
										data-testid={`nav-count-${item.label}`}
										className="ml-auto font-mono text-mono-sm text-muted-foreground"
									>
										{count.text}
									</span>
								)}
							</Link>
						</SidebarItem>
					);
				})}
			</nav>
			<div className="mt-auto flex flex-col gap-1">
				<Separator className="my-2" />
				<SidebarItem collapsed={collapsed} label="命令面板">
					<RowButton
						type="button"
						onClick={() => open("command-palette")}
						className={rowClass(collapsed, true)}
					>
						<SearchIcon aria-hidden />
						<span className={cn("truncate", collapsed && "sr-only")}>命令面板</span>
						{!collapsed && <Kbd className="ml-auto">{shortcutText("command-palette")}</Kbd>}
					</RowButton>
				</SidebarItem>
				{platformAdmin && (
					<SidebarItem collapsed={collapsed} label="用户管理">
						<Link
							to="/admin/users"
							className={rowClass(collapsed, true)}
							activeProps={{ "aria-current": "page" }}
						>
							<UsersIcon aria-hidden />
							<span className={cn("truncate", collapsed && "sr-only")}>用户管理</span>
						</Link>
					</SidebarItem>
				)}
				{tokens && (
					<SidebarItem collapsed={collapsed} label="项目令牌">
						<Link
							to="/p/$project/tokens"
							params={{ project }}
							className={rowClass(collapsed, true)}
							activeProps={{ "aria-current": "page" }}
						>
							<TicketIcon aria-hidden />
							<span className={cn("truncate", collapsed && "sr-only")}>项目令牌</span>
						</Link>
					</SidebarItem>
				)}
				{secrets && (
					<SidebarItem collapsed={collapsed} label="项目密钥">
						<Link
							to="/p/$project/secrets"
							params={{ project }}
							className={rowClass(collapsed, true)}
							activeProps={{ "aria-current": "page" }}
						>
							<LockKeyholeIcon aria-hidden />
							<span className={cn("truncate", collapsed && "sr-only")}>项目密钥</span>
						</Link>
					</SidebarItem>
				)}
				{hasAdminRows && <Separator className="my-2" />}
				{identity.status === "user" && (
					<div className={cn("mt-1", collapsed && "flex justify-center")}>
						<AccountMenu user={identity.user} collapsed={collapsed} />
					</div>
				)}
				<SidebarItem collapsed={collapsed} label={collapsed ? "展开侧边栏" : "折叠侧边栏"}>
					<RowButton
						type="button"
						aria-expanded={!collapsed}
						onClick={toggleSidebar}
						className={cn(
							"flex h-8 w-full cursor-pointer items-center gap-2 rounded-sm px-3 text-meta text-muted-foreground transition-colors hover:bg-accent hover:text-foreground [&_svg]:size-4 [&_svg]:flex-none",
							collapsed && "h-9 w-9 justify-center self-center px-0",
						)}
					>
						{collapsed ? <PanelLeftOpenIcon aria-hidden /> : <PanelLeftCloseIcon aria-hidden />}
						<span className={cn("truncate", collapsed && "sr-only")}>
							{collapsed ? "展开侧边栏" : "折叠侧边栏"}
						</span>
					</RowButton>
				</SidebarItem>
			</div>
		</aside>
	);
}

/** 折叠时用悬浮提示显示名称。 */
function SidebarItem({
	collapsed,
	label,
	children,
}: {
	collapsed: boolean;
	label: string;
	children: React.ReactElement;
}) {
	if (!collapsed) return children;
	return (
		<Tooltip>
			<TooltipTrigger render={children} />
			<TooltipContent side="right">{label}</TooltipContent>
		</Tooltip>
	);
}

/** 主画板顶部的单行融合顶栏（56）：左侧面包屑，右侧成员头像叠组。 */
function Topbar() {
	const project = useProject();
	const projects = useProjects();
	const crumbs = useMatches().flatMap((m) => m.staticData.crumb ?? []);
	const current = projects.data?.projects.find((p) => p.id === project);

	return (
		<header
			data-slot="shell-topbar"
			className="flex h-(--shell-topbar) flex-none items-center gap-3 border-b border-border pr-4 pl-6"
		>
			<nav aria-label="面包屑" className="min-w-0">
				<ol className="m-0 flex list-none items-center gap-2 p-0 text-meta text-muted-foreground">
					<li className="truncate">
						{current ? (
							<MemberText field="project.display_name" text={current.display_name} />
						) : (
							<MemberText field="project.id" text={project} />
						)}
					</li>
					{crumbs.map((crumb) => (
						<li key={crumb} className="flex items-center gap-2">
							<span aria-hidden>/</span>
							{crumb === crumbs[crumbs.length - 1] ? (
								<span aria-current="page" className="text-foreground">
									{crumb}
								</span>
							) : (
								crumb
							)}
						</li>
					))}
				</ol>
			</nav>
			<span className="flex-1" />
			<MutedAvatarStack project={project} />
		</header>
	);
}
