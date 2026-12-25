import { PROJECT_ROLES, type ProjectRoleName, SCOPES, type Scope } from "@sfly/schema";
import { PROJECTS } from "#/lib/copy";

/**
 * 项目角色与平台账号的权限说明（#1410，ADR 0029）：
 * - 项目角色的范围：只读 = 读；编辑者 = 读、运行、编辑、发布；项目管理员 = 全部五项（含管理）。
 * - 平台账号只有「是不是平台管理员」一个标记，不是三档项目角色。
 * 这里的常量、计数和样式映射都从页面组件分开，单测直接对着它们验证页面说的和 ADR 0029 一致。
 */

export interface ScopeRow {
	scope: Scope;
	label: string;
	description: string;
}

/** ADR 0029 范围表的五行（顺序固定：读、运行、编辑、发布、管理）。 */
export const PROJECT_SCOPE_ROWS: readonly ScopeRow[] = [
	{ scope: "read", label: "读", description: "查看项目内只读内容" },
	{ scope: "run", label: "运行", description: "触发、取消运行" },
	{ scope: "edit", label: "编辑", description: "改场景、版本与设置" },
	{ scope: "publish", label: "发布", description: "发布节点包正式版本" },
	{ scope: "manage", label: "管理", description: "成员、令牌与项目密钥" },
];

/** 每种项目角色有的范围（ADR 0029；控制面的 ROLE_SCOPES 是同一张表）。 */
export const PROJECT_ROLE_SCOPES: Readonly<Record<ProjectRoleName, readonly Scope[]>> = {
	project_admin: ["read", "run", "edit", "publish", "manage"],
	editor: ["read", "run", "edit", "publish"],
	read_only: ["read"],
};

export interface ProjectRoleCard {
	role: ProjectRoleName;
	description: string;
}

/** 角色卡的顺序与说明（10-A1）。 */
const PROJECT_ROLE_CARD_ORDER: readonly ProjectRoleName[] = [
	"project_admin",
	"editor",
	"read_only",
];

const PROJECT_ROLE_CARD_DESCRIPTION: Readonly<Record<ProjectRoleName, string>> = {
	project_admin: "全部权限：读、运行、编辑、发布、管理。",
	editor: "能运行、编辑与发布，不能管理成员与密钥。",
	read_only: "只能查看，不产生任何变更。",
};

export const PROJECT_ROLE_CARD_LIST: readonly ProjectRoleCard[] = PROJECT_ROLE_CARD_ORDER.map(
	(role) => ({
		role,
		description: PROJECT_ROLE_CARD_DESCRIPTION[role],
	}),
);

/** 这个角色有没有这一项范围（ADR 0029）。 */
export const roleAllowsScope = (role: ProjectRoleName, scope: Scope): boolean =>
	PROJECT_ROLE_SCOPES[role].includes(scope);

/** 三档角色的范围表是否和 ADR 0029 的 SCOPES 对齐（每项都是真实范围名）。 */
export const roleScopesMatchSchema = (): boolean =>
	PROJECT_ROLES.every((role) =>
		PROJECT_ROLE_SCOPES[role].every((scope) => (SCOPES as readonly string[]).includes(scope)),
	);

/** 角色胶囊（h24 r-pill 12/16 500 padding 10）：项目管理员 = selection + accent-hover，编辑者 = raised-2 + fg-1，只读 = raised + border + fg-2。 */
export const ROLE_PILL_BASE =
	"inline-flex h-6 flex-none items-center rounded-full px-2.5 text-caption font-medium whitespace-nowrap";

export const PROJECT_ROLE_PILL: Readonly<Record<ProjectRoleName, string>> = {
	project_admin: "bg-selection text-(--primary)",
	editor: "bg-muted text-foreground",
	read_only: "border border-border bg-secondary text-ink-subtle",
};

/** 行内角色下拉里箭头按角色配色（10-A1 的 select-role）。 */
export const PROJECT_ROLE_CHEVRON: Readonly<Record<ProjectRoleName, string>> = {
	project_admin: "text-(--primary)",
	editor: "text-ink-subtle",
	read_only: "text-muted-foreground",
};

/** 平台账号的两档角色胶囊（10-A2）：平台管理员 = selection + accent-hover，普通用户 = raised-2 + fg-1。 */
export const PLATFORM_ROLE_PILL = {
	admin: "bg-selection text-(--primary)",
	regular: "bg-muted text-foreground",
} as const;

export type PlatformRoleKey = keyof typeof PLATFORM_ROLE_PILL;

export const platformRoleKey = (isPlatformAdmin: boolean): PlatformRoleKey =>
	isPlatformAdmin ? "admin" : "regular";

export const platformRoleLabel = (isPlatformAdmin: boolean): string =>
	isPlatformAdmin ? PROJECTS.platformAdmin : "普通用户";

/** 每种角色各有多少人（含已停用的成员，和成员表一致）。 */
export function countProjectRoles(
	members: readonly { role: ProjectRoleName }[],
): Record<ProjectRoleName, number> {
	const counts = Object.fromEntries(PROJECT_ROLES.map((role) => [role, 0])) as Record<
		ProjectRoleName,
		number
	>;
	for (const member of members) counts[member.role] += 1;
	return counts;
}

export interface PlatformAccountCounts {
	admin: number;
	regular: number;
}

/** 平台管理员和普通用户各有多少人（含已停用的账号，和用户表一致）。 */
export function countPlatformUsers(
	users: readonly { is_platform_admin: boolean }[],
): PlatformAccountCounts {
	const counts: PlatformAccountCounts = { admin: 0, regular: 0 };
	for (const user of users) counts[platformRoleKey(user.is_platform_admin)] += 1;
	return counts;
}

interface AccountCardBullet {
	allowed: boolean;
	text: string;
}

export interface AccountCard {
	key: PlatformRoleKey;
	title: string;
	description: string;
	bullets: readonly AccountCardBullet[];
}

/** 用户页下方两张平台账号说明卡（10-A2 / ADR 0029）。 */
export const PLATFORM_ACCOUNT_CARDS: readonly AccountCard[] = [
	{
		key: "admin",
		title: PROJECTS.platformAdmin,
		description:
			"用户上的一个标记：建项目、管理账号、维护公共项目，并在每个项目里拥有项目管理员的权限。",
		bullets: [
			{ allowed: true, text: "建项目；维护公共项目（发布标准节点包）" },
			{ allowed: true, text: "管理账号：建用户、停用和恢复、重置密码" },
			{
				allowed: true,
				text: "在每个项目里拥有项目管理员的全部范围：读、运行、编辑、发布、管理",
			},
			{
				allowed: true,
				text: "不是成员时做的写操作记在「平台管理员的操作」里，项目里的人都能看",
			},
		],
	},
	{
		key: "regular",
		title: "普通用户",
		description: "没有平台标记的本地账号：只能进入被加入的项目，按在该项目里的角色使用。",
		bullets: [
			{ allowed: true, text: "只能进入被加入的项目，按在项目里的角色使用" },
			{
				allowed: true,
				text: "项目里的角色：只读 / 编辑者 / 项目管理员（范围见项目设置）",
			},
			{ allowed: false, text: "看不到「用户管理」，直接打开 /admin/users 只看到「没有权限」" },
			{ allowed: false, text: "没被加进任何项目时，只看到「你还没有加入任何项目」" },
		],
	},
];
