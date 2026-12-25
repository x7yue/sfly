import type { ProjectView } from "@sfly/schema";
import { Link } from "@tanstack/react-router";
import { EmptyState } from "#/components/feedback/states";
import { Page } from "#/components/page";
import { MemberText } from "#/components/untrusted-text";
import { PROJECTS } from "#/lib/copy";
import { INLINE_LINK } from "#/lib/inline-link";
import { FolderXIcon } from "@/components/ui/icon";

/**
 * 地址里的项目进不了（不存在，或者我不是成员；两种说法一样，不透露别的项目有没有）。列出能进的项目；
 * 一个都没有时说明找谁（新用户默认不进任何项目，由平台管理员或项目管理员加，#499）。
 */
export function NoProject({ project, projects }: { project: string; projects: ProjectView[] }) {
	return (
		<Page>
			<EmptyState
				icon={<FolderXIcon aria-hidden />}
				title={projects.length === 0 ? PROJECTS.noneTitle : PROJECTS.noAccessTitle(project)}
				description={
					projects.length === 0 ? PROJECTS.noneDescription : PROJECTS.noAccessDescription
				}
			>
				{projects.length > 0 && (
					<ul className="m-0 flex list-none flex-col items-center gap-1 p-0">
						{projects.map((p) => (
							<li key={p.id}>
								<Link to="/p/$project" params={{ project: p.id }} className={INLINE_LINK}>
									<MemberText field="project.display_name" text={p.display_name} />
								</Link>
								<span className="ml-1.5 font-mono text-mono text-muted-foreground">
									<MemberText field="project.id" text={p.id} />
								</span>
							</li>
						))}
					</ul>
				)}
			</EmptyState>
		</Page>
	);
}
