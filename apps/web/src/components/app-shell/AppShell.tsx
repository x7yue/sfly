import { agentsApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { Link, useMatches } from "@tanstack/react-router";
import {
	LockKeyholeIcon,
	PanelLeftCloseIcon,
	PanelLeftOpenIcon,
	SearchIcon,
	TicketIcon,
	UsersIcon,
} from "lucide-react";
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
import { Kbd } from "@/components/ui/kbd";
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
 * 中后台外壳（Iris 夜航玻璃舱）：12px 外留白里悬浮的玻璃侧边栏（248，收起 68）+ 玻璃顶栏（60）+ 可滚动的内容区。
 * 主导航 7 项用短名（无障碍名称和悬停提示用页面长名，飞书机器人是第 7 项）；底部依次是命令面板、管理员入口（用户管理 / 项目令牌 / 项目密钥）和用户区。
 * 视口窄于 1180（`sideCollapseBelow`）时自动收成一列图标，不产生横向滚动。
 * 由 routes/_shell.tsx 使用；`variant="canvas"` 给编排画布（#1402）：顶栏让出中间一段插槽放画布控件，
 * 内容区换成不滚动的画布凹槽（圆角、边框、sunk，1440×900 时 1156×804），画布里的面板相对凹槽定位。
 * 运行监控等其它全屏页不放在 _shell 下面，不带外壳。
 * 面包屑来自各路由的 `staticData.crumb`，最前面是当前项目名。
 */
export function AppShell({
	children,
	variant = "default",
}: {
	children: React.ReactNode;
	variant?: ShellVariant;
}) {
	const persisted = useSidebarCollapsed();
	const narrow = useMediaQuery("(max-width: 1179px)");
	const collapsed = persisted || narrow;
	const identity = useIdentity();
	const canvas = variant === "canvas";
	const [topbarSlot, setTopbarSlot] = useState<HTMLElement | null>(null);
	return (
		<CanvasTopbarContext.Provider value={canvas ? topbarSlot : null}>
			<div className="fixed inset-0 flex gap-3 p-3">
				<Sidebar collapsed={collapsed} />
				<div className="flex min-w-0 flex-1 flex-col gap-3">
					{canvas ? <CanvasTopbar slotRef={setTopbarSlot} /> : <Topbar />}
					{/* 只有登录着的人受影响（写请求靠登录 Cookie，地址对不上被当作没登录）；还不知道有没有登录时不提示。 */}
					{/* 画布凹槽的几何固定（顶栏下 12 留白就是凹槽），不在这里插提示条。 */}
					{identity.status === "user" && !canvas && <OriginNotice className="mx-5" />}
					{/* 滚动条槽始终预留：页面之间有没有滚动条，内容宽度和右上角的按钮都不跳 */}
					{/* 不加 tabIndex：点空白处焦点落在 body 上，焦点找回（useFocusRecovery）才分得清「用户点了空白」和「元素被移走」。 */}
					{canvas ? (
						<main
							id="main"
							data-canvas-well=""
							className="relative min-h-0 flex-1 overflow-hidden rounded-xl border border-border bg-surface-inset"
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

/** 画布变体的顶栏：和普通顶栏同高同材质，左右各 12 留白；中间是画布顶部控件的插槽（左侧返回 / 名称，右侧保存 / 模式 / 运行）。 */
function CanvasTopbar({ slotRef }: { slotRef: (el: HTMLDivElement | null) => void }) {
	return (
		<header className="border border-border bg-popover bg-popover flex h-(--shell-topbar) flex-none items-center gap-2.5 rounded-xl pr-3 pl-3">
			<div
				ref={slotRef}
				data-canvas-topbar-slot=""
				className="flex min-w-0 flex-1 items-center gap-2.5"
			/>
		</header>
	);
}

/** 侧边栏里的一行（主导航、底部入口共用）：展开时 36 高，收起时 36×36 居中只留图标。 */
const rowClass = (collapsed: boolean, compact: boolean) =>
	cn(
		"relative flex w-full cursor-pointer items-center gap-2.5 whitespace-nowrap no-underline",
		compact
			? "h-8 gap-2 rounded-md px-2.5 text-meta text-ink-subtle [&_svg]:flex-none [&_svg]:text-muted-foreground [&_svg]:size-3.75"
			: "h-9 rounded-md px-2.5 text-body text-ink-subtle [&_svg]:flex-none [&_svg]:text-muted-foreground [&_svg]:size-4",
		"hover:bg-accent hover:text-foreground",
		"aria-[current=page]:bg-selection aria-[current=page]:font-medium aria-[current=page]:text-foreground aria-[current=page]:[&_svg]:text-primary",
		compact ? "bg-secondary" : undefined,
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
				"border border-border bg-popover flex flex-none flex-col overflow-hidden rounded-xl px-3 py-3",
				collapsed ? "w-(--shell-rail)" : "w-(--shell-sidebar)",
			)}
		>
			<div className={cn("mb-3 flex items-center", collapsed && "justify-center")}>
				{identity.status === "user" && <ProjectSwitcher collapsed={collapsed} />}
			</div>
			<nav aria-label="主导航" className="flex flex-col gap-0.5">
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
			<div className="mt-auto flex flex-col gap-0.5">
				<div aria-hidden className="my-2 h-px w-full bg-border" />
				<SidebarItem collapsed={collapsed} label="命令面板">
					<button
						type="button"
						onClick={() => open("command-palette")}
						className={rowClass(collapsed, true)}
					>
						<SearchIcon aria-hidden />
						<span className={cn("truncate", collapsed && "sr-only")}>命令面板</span>
						{!collapsed && (
							<Kbd className="ml-auto h-5.5 min-w-9.5 rounded-sm border-border-strong px-1.5">
								{shortcutText("command-palette")}
							</Kbd>
						)}
					</button>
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
				{hasAdminRows && <div aria-hidden className="my-2 h-px w-full bg-border" />}
				{identity.status === "user" && (
					<div className={cn("mt-1", collapsed && "flex justify-center")}>
						<AccountMenu user={identity.user} collapsed={collapsed} />
					</div>
				)}
				<SidebarItem collapsed={collapsed} label={collapsed ? "展开侧边栏" : "折叠侧边栏"}>
					<button
						type="button"
						aria-expanded={!collapsed}
						onClick={toggleSidebar}
						className={cn(
							"flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-meta text-muted-foreground hover:bg-accent hover:text-foreground [&_svg]:size-4 [&_svg]:flex-none",
							collapsed && "h-9 w-9 justify-center self-center px-0",
						)}
					>
						{collapsed ? <PanelLeftOpenIcon aria-hidden /> : <PanelLeftCloseIcon aria-hidden />}
						<span className={cn("truncate", collapsed && "sr-only")}>
							{collapsed ? "展开侧边栏" : "折叠侧边栏"}
						</span>
					</button>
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

function Topbar() {
	const project = useProject();
	const projects = useProjects();
	const crumbs = useMatches().flatMap((m) => m.staticData.crumb ?? []);
	const current = projects.data?.projects.find((p) => p.id === project);

	return (
		<header className="border border-border bg-popover bg-popover flex h-(--shell-topbar) flex-none items-center gap-2.5 rounded-xl pr-3 pl-5">
			<nav aria-label="面包屑" className="min-w-0">
				<ol className="m-0 flex list-none items-center gap-1.5 p-0 text-meta text-muted-foreground">
					<li className="truncate">
						{current ? (
							<MemberText field="project.display_name" text={current.display_name} />
						) : (
							<MemberText field="project.id" text={project} />
						)}
					</li>
					{crumbs.map((crumb, i) => (
						<li key={crumb} className="flex items-center gap-1.5">
							<span aria-hidden>/</span>
							{i === crumbs.length - 1 ? (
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
