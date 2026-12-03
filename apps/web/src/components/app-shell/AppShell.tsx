import { agentsApi, pendingOperationsApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useMatches } from "@tanstack/react-router";
import { cn } from "cn";
import {
	ChevronRightIcon,
	KeyboardIcon,
	PanelLeftCloseIcon,
	PanelLeftOpenIcon,
	SearchIcon,
} from "lucide-react";
import { agentCounts } from "#/agents/agent-status";
import { AccountMenu } from "#/components/account/AccountMenu";
import { OriginNotice } from "#/components/account/OriginNotice";
import { Keys } from "#/components/page";
import { ProjectSwitcher } from "#/components/projects/ProjectSwitcher";
import { apiQuery } from "#/lib/api";
import { SESSION } from "#/lib/copy";
import { useIdentity } from "#/lib/identity";
import { BACKGROUND_POLL_MS } from "#/lib/polling";
import { useProject, useProjectScopes } from "#/lib/project";
import { approvableCount } from "#/sessions/pending-operations";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { NAV_ITEMS, type NavItem, navLink } from "./navigation";
import { useOverlays } from "./overlays";
import { toggleSidebar, useSidebarCollapsed } from "./sidebar-state";

/**
 * 中后台外壳（原型 shell()）：左侧可折叠的侧边栏 + 顶栏（面包屑、全局搜索入口、账号菜单）+ 可滚动的内容区。
 * 导航项右侧平时显示计数（Agent 在线数），悬停或键盘聚焦时换成跳转快捷键（占同一个位置，不挤宽）。
 * 由 routes/_shell.tsx 使用；全屏页（编排画布、运行监控）不放在 _shell 下面，不带外壳。
 * 面包屑来自各路由的 `staticData.crumb`。
 */
export function AppShell({ children }: { children: React.ReactNode }) {
	const collapsed = useSidebarCollapsed();
	const identity = useIdentity();
	return (
		<div
			className="fixed inset-0 grid"
			style={{
				gridTemplateColumns: `${collapsed ? "var(--sidebar-width-collapsed)" : "var(--sidebar-width)"} 1fr`,
			}}
		>
			<Sidebar collapsed={collapsed} />
			<div className="flex min-w-0 flex-col overflow-hidden">
				<Topbar />
				{/* 只有登录着的人受影响（写请求靠登录 Cookie，地址对不上被当作没登录）；还不知道有没有登录时不提示。 */}
				{identity.status === "user" && <OriginNotice className="mx-5 mt-3" />}
				{/* 滚动条槽始终预留：页面之间有没有滚动条，内容宽度和右上角的按钮都不跳 */}
				<main id="main" className="flex-1 overflow-auto [scrollbar-gutter:stable]">
					{children}
				</main>
			</div>
		</div>
	);
}

function Sidebar({ collapsed }: { collapsed: boolean }) {
	const project = useProject();
	const pathname = useLocation({ select: (l) => l.pathname });
	const { open } = useOverlays();
	const agents = useQuery({
		...apiQuery(agentsApi.list, { params: { project } }),
		refetchInterval: BACKGROUND_POLL_MS,
	});
	// 在线 / 总数，口径和控制台 Agent 面板的标题一样：已停用的不算在总数里（`agentCounts`）。
	const { online, enabled } = agentCounts(agents.data?.agents ?? []);
	// 当前项目里我能处理的待批准的操作（#1085）：会话里越权的请求等人批准时，在哪个页面都看得到「助手」上有数。
	const pending = useQuery({
		...apiQuery(pendingOperationsApi.listProject, {
			params: { project },
			query: { status: "pending" },
		}),
		refetchInterval: BACKGROUND_POLL_MS,
	});
	const scopes = useProjectScopes(project);
	// 读失败了（哪怕缓存里有上次读到的）是「不知道」，不当成 0：侧边栏写「?」并说明读不到（#1099 第 1 轮）。
	// 我在项目里的范围读失败了同样不知道能处理几条。
	const unknown = pending.status === "error" || (!scopes.known && scopes.why === "failed");
	const approvable =
		pending.status === "success" ? approvableCount(pending.data.operations, scopes) : null;
	const counts: Partial<Record<NavItem["to"], { text: string; label?: string; warn?: true }>> = {
		"/p/$project/agents":
			agents.data && agents.data.agents.length > 0 ? { text: `${online}/${enabled}` } : undefined,
		"/p/$project": unknown
			? { text: "?", label: SESSION.operations.pendingUnknown }
			: approvable !== null && approvable > 0
				? {
						text: String(approvable),
						label: SESSION.operations.pendingCount(approvable),
						warn: true,
					}
				: undefined,
	};

	return (
		<aside
			aria-label="侧边栏"
			data-collapsed={collapsed || undefined}
			className="flex flex-col gap-0.5 overflow-hidden border-r border-border-soft bg-surface px-2 py-3"
		>
			<div className="flex items-center gap-2.5 px-1.5 pt-0.5 pb-3.5">
				<span className="grid size-7 flex-none place-items-center rounded-lg bg-primary font-mono text-xs font-semibold text-primary-foreground">
					sf
				</span>
				{!collapsed && (
					<div className="leading-tight">
						<span className="block text-base font-semibold">sfly</span>
						<span className="block text-xs text-fg-3">测试编排平台</span>
					</div>
				)}
			</div>
			<nav aria-label="主导航" className="flex flex-col gap-0.5">
				{NAV_ITEMS.map((item) => (
					<SidebarItem key={item.to} collapsed={collapsed} label={item.label}>
						<Link
							{...navLink(item, project)}
							activeOptions={{ exact: item.to === "/p/$project" }}
							aria-current={
								item.nested && pathname.split("/")[3] === item.nested ? "page" : undefined
							}
							className={cn("group", navItemClass(collapsed))}
							activeProps={{ "aria-current": "page" }}
						>
							<item.icon aria-hidden />
							<span className={cn(collapsed && "sr-only")}>{item.label}</span>
							{!collapsed && (
								<span className="ml-auto grid justify-items-end">
									{counts[item.to] && (
										<span
											data-testid={`nav-count-${item.label}`}
											title={counts[item.to]?.label}
											className={cn(
												"col-start-1 row-start-1 font-mono text-2xs group-hover:opacity-0 group-focus-visible:opacity-0",
												counts[item.to]?.warn ? "text-warn-fg" : "text-fg-3",
											)}
										>
											{counts[item.to]?.label ? (
												<>
													<span aria-hidden>{counts[item.to]?.text}</span>
													<span className="sr-only">{counts[item.to]?.label}</span>
												</>
											) : (
												counts[item.to]?.text
											)}
										</span>
									)}
									<span
										aria-hidden
										className="col-start-1 row-start-1 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
									>
										<Keys shortcut={item.shortcut} />
									</span>
								</span>
							)}
						</Link>
					</SidebarItem>
				))}
			</nav>
			<div className="flex-1" />
			<SidebarItem collapsed={collapsed} label="快捷键">
				<button type="button" className={navItemClass(collapsed)} onClick={() => open("shortcuts")}>
					<KeyboardIcon aria-hidden />
					<span className={cn(collapsed && "sr-only")}>快捷键</span>
					{!collapsed && <Keys shortcut="shortcuts-help" className="ml-auto" />}
				</button>
			</SidebarItem>
			<SidebarItem collapsed={collapsed} label={collapsed ? "展开侧边栏" : "折叠侧边栏"}>
				<button
					type="button"
					className={navItemClass(collapsed)}
					aria-expanded={!collapsed}
					onClick={toggleSidebar}
				>
					{collapsed ? <PanelLeftOpenIcon aria-hidden /> : <PanelLeftCloseIcon aria-hidden />}
					<span className={cn(collapsed && "sr-only")}>
						{collapsed ? "展开侧边栏" : "折叠侧边栏"}
					</span>
					{!collapsed && <Keys shortcut="toggle-sidebar" className="ml-auto" />}
				</button>
			</SidebarItem>
		</aside>
	);
}

const navItemClass = (collapsed: boolean) =>
	cn(
		"relative flex h-8.5 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-sm whitespace-nowrap text-fg-2 no-underline hover:bg-raised hover:text-fg-1 [&_svg]:size-4 [&_svg]:flex-none",
		"aria-[current=page]:bg-selected-bg aria-[current=page]:text-fg-1 aria-[current=page]:before:absolute aria-[current=page]:before:inset-y-2 aria-[current=page]:before:-left-2 aria-[current=page]:before:w-0.5 aria-[current=page]:before:rounded-sm aria-[current=page]:before:bg-primary",
		collapsed && "justify-center px-0",
	);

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
	const { open } = useOverlays();
	const identity = useIdentity();
	const crumbs = useMatches().flatMap((m) => m.staticData.crumb ?? []);

	return (
		<header className="flex h-(--topbar-height) flex-none items-center gap-2.5 border-b border-border-soft bg-bg pr-4 pl-5">
			{identity.status === "user" && <ProjectSwitcher />}
			<nav aria-label="面包屑">
				<ol className="m-0 flex list-none items-center gap-1.5 p-0 text-sm text-fg-3">
					<li>sfly</li>
					{crumbs.map((crumb, i) => (
						<li key={crumb} className="flex items-center gap-1.5">
							<ChevronRightIcon aria-hidden className="size-3.5" />
							{i === crumbs.length - 1 ? (
								<span aria-current="page" className="text-fg-1">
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
			<button
				type="button"
				onClick={() => open("command-palette")}
				className="flex h-7.5 w-70 cursor-pointer items-center gap-2 rounded-lg border border-border bg-sunk pr-2 pl-2.5 text-sm text-fg-3 hover:border-border-strong"
			>
				<SearchIcon aria-hidden className="size-4" />
				搜索页面、场景、命令…
				<Keys shortcut="command-palette" className="ml-auto" />
			</button>
			{/* 页面刚打开、还没问到身份时不显示；没有登录的人已经被带到登录页（main.tsx）。 */}
			{identity.status === "user" && <AccountMenu user={identity.user} />}
		</header>
	);
}
