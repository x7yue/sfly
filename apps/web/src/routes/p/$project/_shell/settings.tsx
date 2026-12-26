import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { Page, PageHeader } from "#/components/page";
import { MemberText } from "#/components/untrusted-text";
import { PAGE, PROJECTS } from "#/lib/copy";
import { hasScope, useProjectScopes, useProjects } from "#/lib/project";
import { AdminActionsPanel } from "#/projects/admin-actions";
import { MembersPanel } from "#/projects/members";
import { RenameProjectDialog } from "#/projects/RenameProjectDialog";
import { Button } from "@/components/ui/button";
import { PlusIcon, UsersIcon } from "@/components/ui/icon";
import { Notice } from "@/components/ui/small-parts";

export const Route = createFileRoute("/p/$project/_shell/settings")({
	staticData: { crumb: PAGE.projectSettings },
	component: ProjectSettingsRoute,
});

/**
 * 项目设置（#499）：项目的显示名、成员、平台管理员在这个项目里的操作记录。项目里的人都能看成员和记录；改显示名、加人、
 * 改角色、移除要「管理」范围（没有就不显示这些操作，服务端照样检查）。
 */
function ProjectSettingsRoute() {
	const { project } = Route.useParams();
	const manage = hasScope(useProjectScopes(), "manage");
	const current = useProjects().data?.projects.find((p) => p.id === project);
	const [renaming, setRenaming] = useState(false);
	const [adding, setAdding] = useState(false);
	return (
		<Page>
			<PageHeader
				title={PAGE.projectSettings}
				description={
					<>
						{/* 显示名称和地址里的项目标识都是成员写的，按字段表显示（#714）。 */}
						{current && current.display_name !== project && (
							<>
								<MemberText field="project.display_name" text={current.display_name} />{" "}
							</>
						)}
						<span className="font-mono text-foreground">
							<MemberText field="project.id" text={project} />
						</span>
					</>
				}
				actions={
					manage && (
						<div className="flex items-center gap-2">
							<Button onClick={() => setRenaming(true)}>{PROJECTS.rename}</Button>
							<Button variant="primary" onClick={() => setAdding(true)}>
								<PlusIcon aria-hidden="true" />
								{PROJECTS.addMember}
							</Button>
						</div>
					)
				}
			/>
			<Notice className="mb-4" icon={<UsersIcon aria-hidden="true" />}>
				项目里所有人都能看到成员名单和角色；加成员、改角色、移除需要「管理」范围。
			</Notice>
			<MembersPanel project={project} manage={manage} adding={adding} onAddingChange={setAdding} />
			<AdminActionsPanel project={project} />
			{current && (
				<RenameProjectDialog
					project={project}
					displayName={current.display_name}
					open={renaming}
					onOpenChange={setRenaming}
				/>
			)}
		</Page>
	);
}
