import { z } from "zod";
import { nameProblem, nameRefinement } from "../text-safety.js";
import { LoginName } from "./accounts.js";
import { AgentNameText } from "./agents.js";
import { endpoint, Timestamp } from "./contract.js";
import { SCOPES } from "./scopes.js";

/**
 * 项目本身和它的成员的接口契约（约定见 ./contract.ts，ADR 0029「用户、项目与角色」，#499）：建项目、列出我的项目、改显示名、
 * 成员的列出和增删改，以及登记工作台（ADR 0027、#549）。
 */

/** 项目标识的写法（和库里的 `projects_id_format` 同一条规则）：小写字母、数字、连字符，不以连字符开头，最长 63 个字符。 */
export const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const PROJECT_ID_RULE =
	"项目标识只能用小写字母、数字和连字符，不以连字符开头，最长 63 个字符（它出现在地址里，建好之后不能改）";
export const ProjectIdText = z.string().regex(PROJECT_ID_PATTERN, PROJECT_ID_RULE);

/** 成员的角色（ADR 0029）：只读、编辑者、项目管理员；每种是固定的一组范围。 */
export const PROJECT_ROLES = ["read_only", "editor", "project_admin"] as const;
export const ProjectRoleName = z.enum(PROJECT_ROLES);
export type ProjectRoleName = z.infer<typeof ProjectRoleName>;

/** 角色的中文名（GLOSSARY 的词），控制台和命令行显示用。 */
export const PROJECT_ROLE_LABELS = {
	read_only: "只读",
	editor: "编辑者",
	project_admin: "项目管理员",
} as const satisfies Record<ProjectRoleName, string>;

/** 项目的显示名：去掉首尾空白后 1 到 64 个字符，不含看不见的字符（和账号的显示名同一条规则）。 */
export const ProjectDisplayName = z
	.string()
	.trim()
	.min(1, "显示名不能为空")
	.max(64, "显示名不能超过 64 个字符")
	.refine((name) => nameProblem(name) === undefined, nameRefinement("显示名"));

/** 一个项目，以及发起请求的人在里面的角色和范围。 */
export const ProjectView = z.object({
	/** 项目标识：不可修改，出现在路径里。 */
	id: z.string(),
	display_name: z.string(),
	/** 我在这个项目里的角色；平台管理员不是成员时为 null（他仍然有项目管理员的范围）。 */
	role: ProjectRoleName.nullable(),
	/**
	 * 我此刻在这个项目里有的范围（个人令牌是令牌的范围和角色的交集）。控制台据此决定显示哪些操作；它不是授权，每个请求服务端照样检查。
	 */
	scopes: z.array(z.enum(SCOPES)),
});
export type ProjectView = z.infer<typeof ProjectView>;

export const ProjectList = z.object({ projects: z.array(ProjectView) });
export type ProjectList = z.infer<typeof ProjectList>;

/** 一个成员。 */
export const ProjectMember = z.object({
	user_id: z.string(),
	login_name: z.string(),
	display_name: z.string(),
	role: ProjectRoleName,
	/** 这个用户被停用了：他的凭据现在什么都做不了，成员关系还在，启用后照旧。 */
	disabled: z.boolean(),
	/** 加入项目的时间（改角色不变）。 */
	joined_at: Timestamp,
});
export type ProjectMember = z.infer<typeof ProjectMember>;

export const ProjectMemberList = z.object({ members: z.array(ProjectMember) });
export type ProjectMemberList = z.infer<typeof ProjectMemberList>;

const ProjectParams = z.object({ project: z.string().min(1) });
const MemberParams = z.object({ project: z.string().min(1), login_name: LoginName });

/**
 * 平台管理员在这个项目里的一次写操作（ADR 0029「用户、项目与角色」）：他不是成员时的写，和他是成员、但角色没有这个范围、
 * 靠平台管理员的权限才通过的写。角色本来就够的写、所有读都不记。
 */
/**
 * 平台管理员这次写**做了什么**（#1089）：写入的那一处在做成之后算好、和状态码一起存下的种类和对象，不是事后从接口模板推的。
 * 只有下面这几种写有；别的写、这之前的记录、没做成的（4xx）和结果未知的都是 null，页面照旧显示接口和资源。
 * 名称（场景名、项目名）是写下时的样子，之后改名不跟着变。
 */
export const AdminActionDone = z.discriminatedUnion("kind", [
	/** 建了这个项目（建项目时授予别人第一位项目管理员的那两条之一）。 */
	z.object({ kind: z.literal("project_created"), display_name: z.string() }),
	/** 加了成员（原来不是成员）。 */
	z.object({ kind: z.literal("member_added"), login_name: z.string(), role: ProjectRoleName }),
	/** 改了成员的角色（`from` 是改之前的）。 */
	z.object({
		kind: z.literal("member_role_changed"),
		login_name: z.string(),
		from: ProjectRoleName,
		role: ProjectRoleName,
	}),
	/** 移除了成员。 */
	z.object({ kind: z.literal("member_removed"), login_name: z.string(), role: ProjectRoleName }),
	/** 建了场景。 */
	z.object({ kind: z.literal("scenario_created"), scenario_id: z.string(), name: z.string() }),
	/** 存出了场景的一个新版本：保存版本（`versions`）、按操作改（`edits`）、恢复历史版本（`restore`）都是这一种（#1114）。 */
	z.object({
		kind: z.literal("scenario_version_saved"),
		scenario_id: z.string(),
		name: z.string(),
		version: z.number().int(),
	}),
]);
export type AdminActionDone = z.infer<typeof AdminActionDone>;

export const AdminActionView = z.object({
	id: z.string(),
	at: Timestamp,
	/** 做这件事的平台管理员。 */
	user: z.object({ login_name: z.string(), display_name: z.string() }),
	/** 调用的接口：方法和路径模板（`POST /orchestrations/:id/versions`），不是实际地址。 */
	route: z.string(),
	/**
	 * 作用在哪个资源上：契约里的资源类别和定位它的值（路径参数；列表和新建没有，为 null）。
	 * 建项目时授予第一位项目管理员的那条是 `member`，值是被授予的用户 ID。
	 */
	resource_kind: z.string(),
	resource_id: z.string().nullable(),
	/** 经哪个令牌（令牌的名称）；用控制台登录时为 null。 */
	token_name: z.string().nullable(),
	/** 他那时在这个项目里的角色；不是成员为 null。 */
	member_role: ProjectRoleName.nullable(),
	/**
	 * 响应的状态码。只有 2xx、3xx、4xx 说明了结果；null（还在处理、进程在写下结果之前退出了）和 5xx（出错之前可能已经做成了一部分）
	 * 都是「结果未知」。
	 */
	status: z.number().int().nullable(),
	/** 做了什么（{@link AdminActionDone}）；没有时为 null。 */
	done: AdminActionDone.nullable(),
});
export type AdminActionView = z.infer<typeof AdminActionView>;

/** 一页最多的记录数。 */
export const MAX_ADMIN_ACTION_PAGE = 200;

/** 记录的分页游标：不透明字符串，由上一页的 `before` 原样传回。 */
const AdminActionCursor = z.string();

export const AdminActionPageQuery = z.object({
	/** 读这个游标之前（更早）的记录；不给时读最新的一页。空字符串等于没给。 */
	before: z.preprocess((v) => (v === "" ? undefined : v), AdminActionCursor.optional()),
	/** 一页最多多少条（默认 50）。 */
	limit: z.coerce.number().int().min(1).max(MAX_ADMIN_ACTION_PAGE).default(50),
});

/** 一页记录，从新到旧（时间相同时按 ID）。 */
export const AdminActionPage = z.object({
	actions: z.array(AdminActionView),
	/** 读更早的一页：下一次请求的 before；没有更早的记录时为 null。 */
	before: AdminActionCursor.nullable(),
});
export type AdminActionPage = z.infer<typeof AdminActionPage>;

/** 成员接口里「项目里没有项目管理员了」的说明：移除或降级最后一位项目管理员时的 409。 */
export const LAST_PROJECT_ADMIN = "last_project_admin";

export const projectsApi = {
	/**
	 * 建一个项目（平台管理员）。标识建好之后不能改；重复是 409 `project_exists`（默认项目 `default`、公共项目 `public` 也算）。
	 * 同时把一位用户加成它的项目管理员：`admin` 给出登录名（没有这个用户是 404 `user_not_found`），不给就是建项目的人自己。
	 * 响应是建项目的人在新项目里的角色和范围。只认平台管理员本人的登录 Cookie 和个人令牌（`ACCOUNT_ROUTES`）。
	 */
	create: endpoint({
		method: "POST",
		path: "/projects",
		summary: "建一个项目（平台管理员），并指定它的第一位项目管理员",
		effect: "write",
		resource: { kind: "account", target: "collection" },
		client: false,
		key: ["projects", "create"],
		body: z
			.object({
				id: ProjectIdText,
				display_name: ProjectDisplayName,
				/** 第一位项目管理员的登录名；不给就是建项目的人自己。 */
				admin: LoginName.optional(),
			})
			.strict(),
		response: ProjectView,
	}),
	/**
	 * 列出我能进的项目：我是成员的；平台管理员看到全部。每一项带我的角色和此刻的范围（控制台的项目切换据此显示）。
	 * 认登录和个人令牌：限定了项目的个人令牌只列那一个项目。一个项目都不属于时是空列表（新建的用户默认不进任何项目，
	 * 由平台管理员或项目管理员加进来）。
	 */
	list: endpoint({
		method: "GET",
		path: "/projects",
		summary: "列出我能进的项目（我是成员的；平台管理员看到全部），带我的角色和范围",
		effect: "read",
		resource: { kind: "account", target: "self" },
		client: false,
		key: ["projects", "list"],
		response: ProjectList,
	}),
	/** 改项目的显示名（标识不可修改）。要「管理」范围，只认人的凭据。 */
	rename: endpoint({
		method: "PATCH",
		path: "/projects/:project",
		summary: "改项目的显示名",
		effect: "write",
		resource: { kind: "project", target: { params: "project" } },
		client: false,
		key: ["projects", "rename"],
		params: ProjectParams,
		body: z.object({ display_name: ProjectDisplayName }).strict(),
		response: ProjectView,
	}),
	/** 列出项目的成员（按登录名排序）。项目里的任何人都能看（「读」范围）：同事是谁、各自什么角色。 */
	listMembers: endpoint({
		method: "GET",
		path: "/projects/:project/members",
		summary: "列出项目的成员和各自的角色",
		effect: "read",
		resource: { kind: "project", target: { params: "project" } },
		client: false,
		key: ["projects", "members"],
		params: ProjectParams,
		response: ProjectMemberList,
	}),
	/**
	 * 把一个用户加进项目，或改他的角色（按登录名；不是成员就加进来，是就改角色，幂等）。要「管理」范围，只认人的凭据。
	 * 没有这个登录名的用户是 404 `user_not_found`。把最后一位项目管理员降级是 409 `last_project_admin`。
	 * 停用的用户也能加：他启用之后就能用。
	 */
	putMember: endpoint({
		method: "PUT",
		path: "/projects/:project/members/:login_name",
		summary: "把一个用户加进项目，或改他的角色",
		effect: "write",
		resource: { kind: "project", target: { params: "project" } },
		client: false,
		key: ["projects", "put-member"],
		params: MemberParams,
		body: z.object({ role: ProjectRoleName }).strict(),
		response: ProjectMember,
	}),
	/**
	 * 把一个成员移出项目，下一个请求起他在这个项目里什么都做不了（不是成员的项目是 404）。要「管理」范围，只认人的凭据。
	 * 不是成员是 404 `member_not_found`；移除最后一位项目管理员是 409 `last_project_admin`（先让别人当项目管理员）。
	 * 可以移除自己。
	 */
	removeMember: endpoint({
		method: "DELETE",
		path: "/projects/:project/members/:login_name",
		summary: "把一个成员移出项目",
		effect: "write",
		resource: { kind: "project", target: { params: "project" } },
		removes: true,
		client: false,
		key: ["projects", "remove-member"],
		params: MemberParams,
		response: z.undefined(),
	}),
	/**
	 * 平台管理员在这个项目里的写操作记录，从新到旧分页（#499）。平台管理员在每个项目里都有项目管理员的权限，拦不住，
	 * 所以对项目透明：项目里的任何人都能看（「读」范围）。游标不是之前返回的 `before` 时 400。
	 */
	adminActions: endpoint({
		method: "GET",
		path: "/projects/:project/admin-actions",
		summary: "平台管理员在这个项目里的写操作记录，从新到旧分页",
		effect: "read",
		resource: { kind: "project", target: { params: "project" } },
		client: false,
		key: ["projects", "admin-actions"],
		params: ProjectParams,
		query: AdminActionPageQuery,
		response: AdminActionPage,
	}),
};

/** 登记的结果：登记了哪台 Agent，和它换下来的上一台（第一次登记、或登记的就是同一台时为 null）。 */
export const WorkbenchRegistration = z.object({
	/** 项目标识。 */
	project: z.string(),
	/** 现在登记的工作台：Agent 的名字。 */
	agent: z.string(),
	/** 换下来的上一台工作台；第一次登记为 null，登记的就是同一台时也是 null（没有换）。 */
	previous_agent: z.string().nullable(),
});
export type WorkbenchRegistration = z.infer<typeof WorkbenchRegistration>;

export const projectWorkbenchApi = {
	/**
	 * 登记这个项目的工作台（助手的会话在哪台 Agent 上做事，ADR 0027）。要「管理」范围，只认人的凭据（登录、个人令牌）。
	 * **登记之后控制面只接受 Agent 凭据**：共享令牌和不带凭据的连接都被拒绝，对整个部署生效，不只这个项目
	 * （共享令牌不发给工作台，但工作台在网络上够得着控制面，别处泄露的共享令牌就能冒充一台还没换凭据的 Agent，ADR 0029）。
	 * 这个开关由库里是不是有项目登记了工作台得出，控制面重启后照旧；**没有注销登记的接口**：要换工作台，用另一台 Agent 再登记一次
	 * （工作台本身要满足下面的前三条），响应里的 `previous_agent` 是换下来的；登记同一台是幂等的。
	 *
	 * 登记的条件（任何一条不满足都是 409，不改任何东西，`error.code` 就是下面写的）：
	 * - `workbench_agent_unknown`：这个项目里没有这台 Agent（它要先用自己的 Agent 凭据连上来过一次；别的项目里的名字和不存在一样）；
	 * - `workbench_agent_disabled`：这台 Agent 被停用了；
	 * - `workbench_agent_not_on_credential`：这台 Agent 最近一次连接用的不是 Agent 凭据；
	 * - `agents_not_on_credentials`：部署里还有没有停用的 Agent 最近一次连接用的不是 Agent 凭据（只签发过凭据、没用它连上过的也算没换）；
	 *   `details.agents` 列出**这个项目里**的名字，`details.other_projects` 是别的项目里的台数（不给名字，#778）：为它们签发 Agent 凭据
	 *   并换上重新连接，或者停用它们（`POST /projects/:project/agents/:name/disable`），再登记；别的项目里的由部署者处理。
	 *   **已经有项目登记过工作台（控制面已经只接受 Agent 凭据）时不再检查这一条**：换工作台只看工作台本身的前三条。
	 * - 403 `workbench_switch_platform_admin_only`：部署里还没有项目登记过工作台，登记的人不是平台管理员。第一次登记打开的是整个部署的
	 *   开关（所有项目只接受 Agent 凭据，不能撤回），要平台管理员（#778）；开关开着以后项目管理员能登记、换自己项目的工作台。
	 *   这一条在工作台本身的三条之后、上一条之前检查。
	 */
	register: endpoint({
		method: "PUT",
		path: "/projects/:project/workbench",
		summary: "登记这个项目的工作台（一台 Agent）；登记之后控制面只接受 Agent 凭据",
		effect: "write",
		resource: { kind: "project", target: { params: "project" } },
		client: false,
		key: ["projects", "register-workbench"],
		params: z.object({ project: z.string().min(1) }),
		body: z
			.object({
				/** 工作台那台 Agent 的名字。 */
				agent: AgentNameText,
			})
			.strict(),
		response: WorkbenchRegistration,
	}),
};
