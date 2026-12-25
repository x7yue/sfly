import type { ProjectView } from "@sfly/schema";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { MemberText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { PROJECTS } from "#/lib/copy";
import { useIdentity } from "#/lib/identity";
import { memberPlain } from "#/lib/member-fields";
import { useProject, useProjects } from "#/lib/project";
import { CreateProjectDialog } from "#/projects/CreateProjectDialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ChevronsUpDownIcon, FolderPlusIcon, ZapIcon } from "@/components/ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useProjectPages } from "./project-pages";

/** 项目下这些页面在切换项目时留在同一页（别的项目的同一个列表）；按 ID 的页面（场景、运行）回到它的列表。 */
const SECTIONS = [
	"orchestrations",
	"runs",
	"agents",
	"packages",
	"feishu-bots",
	"tokens",
	"secrets",
	"settings",
] as const;
type Section = (typeof SECTIONS)[number];

/** 地址 `/p/<项目>/<页面>/…` 里的页面；不在项目下、或是项目首页（控制台）时为 undefined。 */
function sectionOf(pathname: string): Section | undefined {
	const section = pathname.split("/")[3];
	return SECTIONS.find((s) => s === section);
}

const roleText = (project: ProjectView) =>
	project.role === null ? PROJECTS.platformAdmin : PROJECTS.role[project.role];

/**
 * 侧栏顶部的项目切换（#499，Iris：224×44，logo 28 + 项目名 14/22 600 + 上下箭头）：显示页面所在的项目，列出我能进的项目（`GET /projects`）。
 * 切到别的项目时留在同一个页面（运行记录还是运行记录），按 ID 的页面回到列表。一个项目都没有时写明找谁。最下面是当前项目的管理页
 * （项目设置；有「管理」范围的还有项目令牌、项目密钥，#1076），平台管理员还有「建项目」。侧栏收起时只显示 logo。
 */
export function ProjectSwitcher({ collapsed = false }: { collapsed?: boolean }) {
	const project = useProject();
	const projects = useProjects();
	const navigate = useNavigate();
	const { pathname } = useLocation();
	const identity = useIdentity();
	const platformAdmin = identity.status === "user" && identity.user.is_platform_admin;
	const [creating, setCreating] = useState(false);
	const list = projects.data?.projects ?? [];
	const current = list.find((p) => p.id === project);
	const pages = useProjectPages(project);
	const go = (target: string) => {
		const section = sectionOf(pathname);
		void navigate(
			section === undefined
				? { to: "/p/$project", params: { project: target } }
				: { to: `/p/$project/${section}`, params: { project: target } },
		);
	};
	const name = current
		? memberPlain("project.display_name", current.display_name)
		: memberPlain("project.id", project);
	const trigger = (
		<DropdownMenuTrigger
			title={PROJECTS.switcher}
			aria-label={`${PROJECTS.switcher}，${PROJECTS.current}：${name}`}
			className={cn(
				"flex cursor-pointer items-center rounded-sm text-left hover:bg-accent aria-expanded:bg-accent",
				collapsed ? "size-10 justify-center" : "h-12 w-full gap-3 px-2",
			)}
		>
			<span
				aria-hidden
				className="grid size-7 flex-none place-items-center rounded-md bg-primary text-primary-foreground"
			>
				<ZapIcon className="size-4" />
			</span>
			{!collapsed && (
				<>
					<span className="min-w-0 flex-1 truncate text-body font-semibold text-foreground">
						{current ? (
							<MemberText field="project.display_name" text={current.display_name} />
						) : (
							<MemberText field="project.id" text={project} />
						)}
					</span>
					<ChevronsUpDownIcon aria-hidden className="size-4 flex-none text-muted-foreground" />
				</>
			)}
		</DropdownMenuTrigger>
	);
	return (
		<>
			<DropdownMenu>
				{collapsed ? (
					<Tooltip>
						<TooltipTrigger render={trigger} />
						<TooltipContent side="right">{PROJECTS.switcher}</TooltipContent>
					</Tooltip>
				) : (
					trigger
				)}
				<DropdownMenuContent side={collapsed ? "right" : "bottom"} align="start" className="w-64">
					<DropdownMenuGroup>
						<DropdownMenuLabel>{PROJECTS.switcher}</DropdownMenuLabel>
						{projects.data && list.length === 0 && (
							<p className="m-0 px-2 py-1.5 text-body text-muted-foreground">
								{PROJECTS.noneDescription}
							</p>
						)}
						<DropdownMenuRadioGroup value={project} onValueChange={(value) => go(String(value))}>
							{list.map((p) => (
								<DropdownMenuRadioItem key={p.id} value={p.id}>
									<span className="flex min-w-0 flex-col">
										<span className="truncate">
											<MemberText field="project.display_name" text={p.display_name} />
										</span>
										<span className="font-mono text-mono text-muted-foreground">
											<MemberText field="project.id" text={p.id} /> · {roleText(p)}
										</span>
									</span>
								</DropdownMenuRadioItem>
							))}
						</DropdownMenuRadioGroup>
					</DropdownMenuGroup>
					{current && (
						<>
							<DropdownMenuSeparator />
							{pages.map((page) => (
								<DropdownMenuItem
									key={page.to}
									onClick={() => void navigate({ to: page.to, params: { project } })}
								>
									<page.icon />
									{page.label}
								</DropdownMenuItem>
							))}
						</>
					)}
					{platformAdmin && (
						<DropdownMenuItem onClick={() => setCreating(true)}>
							<FolderPlusIcon />
							{PROJECTS.create}
						</DropdownMenuItem>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
			<CreateProjectDialog open={creating} onOpenChange={setCreating} />
		</>
	);
}
