import type { ProjectRoleName } from "@sfly/schema";
import { cn } from "#/lib/cn";
import { PROJECTS } from "#/lib/copy";
import { CheckIcon, XIcon } from "@/components/ui/icon";
import {
	PROJECT_ROLE_CARD_LIST,
	PROJECT_ROLE_PILL,
	PROJECT_SCOPE_ROWS,
	ROLE_PILL_BASE,
	roleAllowsScope,
	type ScopeRow,
} from "./role-access";

/**
 * 项目设置页成员表下方的三张角色权限卡（#1410，10-A1 / ADR 0029；Wave 3 收紧为紧凑网格）：
 * 每张卡说明这个角色有哪些范围、现在有几个人。只读说明，人数与成员表同步（含已停用的成员）。✓ 用 ok 色、× 用三级文字色。
 * 1920 宽下每张卡很宽：范围清单排成两列（≥1760px），把右侧留白用起来，卡片不再是一行行短句撑高。
 */
export function ProjectRoleCards({
	counts,
}: {
	counts: Readonly<Record<ProjectRoleName, number>>;
}) {
	return (
		<section
			data-slot="role-cards"
			aria-label="各角色能做什么"
			className="mt-3 grid grid-cols-1 gap-4 md:grid-cols-3"
		>
			{PROJECT_ROLE_CARD_LIST.map(({ role, description }) => (
				<div key={role} data-role={role} className="rounded-lg border border-border bg-card p-4">
					<div className="flex items-center gap-2">
						<span className={cn(ROLE_PILL_BASE, PROJECT_ROLE_PILL[role])}>
							{PROJECTS.role[role]}
						</span>
						<span className="font-mono text-caption text-muted-foreground tabular-nums">
							{counts[role]} 人
						</span>
					</div>
					<p className="mt-2 mb-0 text-caption text-muted-foreground">{description}</p>
					<ul className="mt-2 mb-0 grid list-none grid-cols-1 gap-x-4 gap-y-1 p-0 min-[1760px]:grid-cols-2">
						{PROJECT_SCOPE_ROWS.map((row: ScopeRow) => (
							<ScopeLine key={row.scope} role={role} row={row} />
						))}
					</ul>
				</div>
			))}
		</section>
	);
}

function ScopeLine({ role, row }: { role: ProjectRoleName; row: ScopeRow }) {
	const { scope, label, description } = row;
	const allowed = roleAllowsScope(role, scope);
	return (
		<li className="flex items-start gap-2" data-scope={scope} data-allowed={allowed}>
			{allowed ? (
				<CheckIcon aria-hidden="true" className="relative top-0.5 size-4 flex-none text-(--ok)" />
			) : (
				<XIcon
					aria-hidden="true"
					className="relative top-0.5 size-4 flex-none text-muted-foreground"
				/>
			)}
			<span
				className={cn(
					"w-8 flex-none text-meta font-medium",
					allowed ? "text-foreground" : "text-muted-foreground",
				)}
			>
				{label}
			</span>
			<span className={cn("text-meta", allowed ? "text-ink-subtle" : "text-muted-foreground")}>
				{description}
			</span>
		</li>
	);
}
