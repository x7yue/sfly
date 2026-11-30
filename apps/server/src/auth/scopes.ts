// 范围与角色（ADR 0029「用户、项目与角色」「一处检查」）。不依赖 Fastify，鉴权模块和它的测试都从这里取。
import { type Effect, type ResourceKind, SCOPE_LABELS, SCOPES, type Scope } from "@sfly/schema";
import type { ProjectRole } from "../db/schema.js";

// 范围的名字和中文名在契约里（@sfly/schema 的 http/tokens.ts）：控制台的令牌页和签发令牌的接口也要用它们。
export { SCOPE_LABELS, SCOPES, type Scope };

/** 每种角色是固定的一组范围（ADR 0029 的范围表）。 */
export const ROLE_SCOPES = {
	read_only: ["read"],
	editor: ["read", "run", "edit", "session_build", "publish"],
	project_admin: ["read", "run", "edit", "session_build", "publish", "manage"],
} as const satisfies Record<ProjectRole, readonly Scope[]>;

/**
 * 项目令牌能带的范围：没有「管理」。成员和角色的管理、Agent 和它的凭据、飞书机器人的管理只能由人做；
 * 令牌行里写了 `manage` 也不认（签发令牌的接口不会签出带管理的项目令牌，这里是第二道防线）。
 */
export const PROJECT_TOKEN_SCOPES: readonly Scope[] = SCOPES.filter((scope) => scope !== "manage");

/**
 * 会话令牌能带的范围：读、运行、编辑、会话构建（ADR 0029 范围表的会话令牌一列）。发布要人批准（#496 之前一律拒绝），
 * 管理不能；令牌行里写了这两个也不认（签发的地方只签这四个，这里是第二道防线）。
 */
export const SESSION_TOKEN_SCOPES: readonly Scope[] = ["read", "run", "edit", "session_build"];

/** 平台管理员在每个项目里都有项目管理员的权限。 */
export const PLATFORM_ADMIN_SCOPES: readonly Scope[] = ROLE_SCOPES.project_admin;

/**
 * 一个用户在一个项目里此刻有的范围（不含令牌自己限定的范围）：平台管理员有项目管理员的全部（项目要真的存在，由调用方判断），
 * 成员按角色，不是成员也不是平台管理员的什么都没有。访问检查（`access-guard.ts`）和控制台要的 `CurrentUser.scopes`
 * （`AccountService.scopesIn`）都用它，范围的算法只有这一份。
 */
export function userScopes(
	user: { isPlatformAdmin: boolean },
	role: ProjectRole | null,
): readonly Scope[] {
	if (user.isPlatformAdmin) return PLATFORM_ADMIN_SCOPES;
	return role === null ? [] : ROLE_SCOPES[role];
}

/**
 * 范围表的一行：这类资源的写要什么范围（`write` 是 null 表示没有任何人和程序能写）；读几乎都是「读」，
 * 例外写在 `read` 里（项目的管理面：列表也要「管理」）。
 */
interface ScopeRow {
	read?: Scope;
	write: Scope | null;
	/** 写是不是只有人能做（只有登录的用户和个人令牌算人，{@link writeNeedsPerson}）：每一行都要写，漏写过不了类型检查。 */
	humanOnly: boolean;
}

/**
 * 「接口作用在哪类资源上 × 只读或写」查出范围（ADR 0029「一处检查」的范围表）。`write` 是 null 的类别，
 * 没有任何人和程序（令牌、登录）能写：只有 Agent 凭据能写，走它自己的接口清单（`AGENT_CREDENTIAL_ROUTES`，./access-rules.ts）。
 * 读几乎都是「读」；例外是项目的管理面（`project`：成员、项目令牌、项目密钥）：列表也要「管理」，只读和编辑者看不到。
 * 写成 `Record<ResourceKind, …>`：契约里加一个资源类别，这里不加一行就过不了类型检查，不会悄悄没人管。
 */
export const SCOPE_TABLE = {
	scenario: { write: "edit", humanOnly: false },
	run: { write: "run", humanOnly: false },
	task: { write: null, humanOnly: false },
	package: { write: "publish", humanOnly: false },
	agent: { write: "manage", humanOnly: false },
	// 我的开发 Agent（ADR 0029「凭据」）：编辑者在自己的开发机上注册；只认有用户的人的凭据（登录、个人令牌）：
	// 开发 Agent 的凭据记在这个用户名下，名字里带着他的登录名，没有用户的凭据（项目令牌）和代用户干活的会话令牌不能替他注册。
	dev_agent: { write: "edit", humanOnly: true },
	feishu_bot: { write: "manage", humanOnly: false },
	// 建会话、对它说话、停止它，都是在驱动对场景的修改（ADR 0029 的范围表没有会话这一行，ADR 0027 补记）；
	// 而且只有人能做（ADR 0032）：项目令牌（服务账号）和会话令牌不行，会话是一个人和助手的对话，要有发起人。
	session: { write: "edit", humanOnly: true },
	// 会话构建（#795）：登记在会话下，要「会话构建」范围；会话令牌能登记到自己的会话（ADR 0029 范围表）。
	session_build: { write: "session_build", humanOnly: false },
	system: { write: null, humanOnly: false },
	// 账号不属于项目，不走范围表：各接口认哪种凭据由 `ACCOUNT_ROUTES`（./access-rules.ts）规定。
	account: { write: null, humanOnly: false },
	// 项目本身、成员、项目令牌和项目密钥：是项目的管理面，读和写都要管理（成员的列表和平台管理员的操作记录例外，见 MEMBER_READS）；
	// 写只有人能做（ADR 0032 的白名单）。
	project: { read: "manage", write: "manage", humanOnly: true },
} as const satisfies Record<ResourceKind, ScopeRow>;

/**
 * `project` 类别里只要「读」的接口（#499）：成员的列表，项目里的任何人都看得到同事是谁、各自什么角色；
 * 平台管理员在这个项目里的写操作记录，对项目透明（ADR 0029）。项目令牌、项目密钥的列表仍然要「管理」。
 */
export const MEMBER_READS: ReadonlySet<string> = new Set([
	"GET /projects/:project/members",
	"GET /projects/:project/admin-actions",
]);

/**
 * 这个接口的写是不是只有人能做（范围表里的 `humanOnly`，ADR 0032）：在「范围够」之上再加一道「凭据必须是人」——
 * 只有登录的用户和个人令牌（它是用户本人的凭据，命令行和 API 客户端用）算人，别的凭据一律不行（项目令牌是服务账号，
 * 没有用户；会话令牌是助手干活用的；新种类的凭据默认也不行）。`humanOnly` 每一行都要写（布尔），新的资源类别漏写过不了
 * 类型检查。看的是写落在哪一类上（和范围同一个取法，ADR 0029「一处检查」）：声明了 `creates` 的接口，`resource` 定位到的
 * 那个只被读，看 `creates`；没有声明的看 `resource.kind`。只读不受影响。
 * Agent 凭据和任务凭据走自己的接口清单，不经这里。
 */
export function writeNeedsPerson(route: {
	effect: Effect;
	resource: { kind: ResourceKind };
	creates?: ResourceKind | undefined;
}): boolean {
	if (route.effect === "read") return false;
	return SCOPE_TABLE[route.creates ?? route.resource.kind].humanOnly;
}

/**
 * 一个接口要什么范围：只读看定位到的资源那一类（几乎都是「读」，项目的管理面是「管理」，成员的列表是「读」）；
 * 写看「作用在哪类资源上」：声明了 `creates` 取它，否则取 `resource.kind`。
 * 返回 null 表示没有人和程序能调用它（任务的写）。
 */
export function requiredScope(route: {
	method?: string;
	path?: string;
	effect: Effect;
	resource: { kind: ResourceKind };
	creates?: ResourceKind | undefined;
}): Scope | null {
	if (route.effect === "read") {
		if (MEMBER_READS.has(`${route.method} ${route.path}`)) return "read";
		const row: ScopeRow = SCOPE_TABLE[route.resource.kind];
		return row.read ?? "read";
	}
	return SCOPE_TABLE[route.creates ?? route.resource.kind].write;
}

const isScope = (name: string): name is Scope => (SCOPES as readonly string[]).includes(name);

/**
 * 有用户的凭据在一个项目里的有效范围：令牌的范围和用户此刻在这个项目的范围取交集；
 * 登录没有自己的范围（`granted` 为 undefined），就是用户的范围。令牌里不认识的范围名没有意义，丢掉。
 */
export function effectiveScopes(
	userScopes: readonly Scope[],
	granted: readonly string[] | undefined,
): Scope[] {
	if (granted === undefined) return [...userScopes];
	return granted.filter(isScope).filter((scope) => userScopes.includes(scope));
}
