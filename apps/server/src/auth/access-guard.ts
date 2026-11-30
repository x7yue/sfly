// 契约路由上的一处访问检查（ADR 0029「一处检查」）：解析凭据，按接口的声明得出项目，查归属，查范围。
// 不依赖 Fastify：输入是凭据和接口的声明，输出是「谁、哪个项目、允许还是拒绝、拒绝的原因」，读数据走 {@link AccessStore}。
//
// 不带凭据的请求一律 401（#494），公开的接口（`system`）和账号类里不看凭据的（登录、初始化、状态、登出）除外；带共享令牌的
// HTTP 请求和不带凭据的走同一套（共享令牌不对应任何一台 Agent，也不是人）。过渡窗口里只放行以旧方式连接的 Agent 还要用的三条通道
// （{@link LEGACY_AGENT_ROUTES}，判断在 {@link LegacyAgentAccess}）。带了凭据就一定检查：库里没有的、过期的、吊销的、用户停用的，
// 一律 401。一处例外：吊销自己的凭据的三个接口，停用的用户的登录和个人令牌也认（{@link REVOKE_OWN_ROUTES}，#578），只能用来吊销自己的凭据。
import { randomBytes } from "node:crypto";
import { type ApprovableKind, type RouteDef, TOKEN_PREFIXES } from "@sfly/schema";
import type { Clock } from "../clock.js";
import type { ProjectRole } from "../db/schema.js";
import {
	type ProjectId,
	PUBLIC_PROJECT,
	parseProjectId,
	readableProjects,
} from "../projects/project-id.js";
import { isUuid } from "../util/uuid.js";
import {
	ACCOUNT_ROUTES,
	type AccountCredential,
	AGENT_CREDENTIAL_ROUTES,
	acceptsPersonal,
	credentialRequiredMessage,
	exhaustive,
	LEGACY_AGENT_ROUTES,
	type LegacyAgentRoute,
	LOGIN_ONLY_ROUTES,
	locatorOf,
	needsPlatformAdmin,
	PERSONAL_TOKEN_NOT_ADMIN,
	type ProjectLocator,
	personalTokenMayAdminister,
	REVOKE_OWN_ROUTES,
	routeKey,
	TASK_CREDENTIAL_ROUTES,
	wrongAccountCredential,
} from "./access-rules.js";
import type {
	AccessStore,
	StoredAgentCredential,
	StoredLogin,
	StoredToken,
	StoredUser,
} from "./access-store.js";
import { hashCredential } from "./credential-hash.js";
import { cookieAllowed, type OriginRules } from "./cross-site.js";
import { clearLoginCookieHeader, loginCookieHeader } from "./login-cookie.js";
import {
	effectiveScopes,
	PROJECT_TOKEN_SCOPES,
	requiredScope,
	SCOPE_LABELS,
	type Scope,
	SESSION_TOKEN_SCOPES,
	userScopes,
	writeNeedsPerson,
} from "./scopes.js";

/**
 * 过渡窗口里以旧方式连接的 Agent 还要用的三条 HTTP 通道（{@link LEGACY_AGENT_ROUTES}，ADR 0029「迁移与过渡」，#494）：
 * 这个请求是不是它们要的。窗口关上（任何一个项目登记了工作台）时一律为 false。实现在 src/agents/legacy-agent-access.ts。
 */
export interface LegacyAgentAccess {
	archive(project: ProjectId, name: string, version: string): Promise<boolean>;
	upload(taskId: string): Promise<boolean>;
	taskArtifacts(taskId: string): Promise<boolean>;
}

/** 控制台登录的 Cookie 名（签发在 #490）。 */
export const LOGIN_COOKIE = "sfly_login";

/** 凭据是什么种类（ADR 0029「凭据」）：登录 Cookie、个人令牌、项目令牌、会话令牌，以及 Agent 凭据、任务凭据。 */
export type CredentialKind =
	| "login"
	| "personal"
	| "project"
	| "session"
	| "agent"
	| "task"
	| "approval";

/** 通过检查的凭据：谁、在哪个项目、有哪些范围。处理函数据此记下是谁做的，不再自己读请求头。 */
export interface Access {
	credential: CredentialKind;
	/** 用户 ID；项目令牌、Agent 凭据、任务凭据没有用户。 */
	userId: string | null;
	/** 显示名：有用户时是用户的显示名，否则是令牌的名称（Agent 凭据是 Agent 的名字）。 */
	name: string;
	/** 经哪个令牌（令牌的名称，ADR 0029「经 …」）；登录和 Agent 凭据没有。 */
	tokenName: string | null;
	/** 登录 Cookie 对应的登录（`logins.id`）；其余凭据没有。注销和停用时按它关掉打开的事件流。 */
	loginId: string | null;
	/** 令牌的 ID（`api_tokens.id`）；登录和 Agent 凭据没有。 */
	tokenId: string | null;
	/**
	 * 会话令牌属于的会话（ADR 0029「经 …」：会话令牌记会话）；其余凭据为 null。运行和场景版本记着它，
	 * 依据是请求带的会话令牌，不是模型在对话里怎么说，也不是可以伪造的 `x-sfly-client` 标注。
	 */
	sessionId: string | null;
	/**
	 * 这次请求在 `platform_admin_actions` 里的记录（平台管理员靠自己的权限做的写）；没有记录为 null。
	 * 请求结束时用它回填响应的状态码（{@link AccessGuard.finishAdminWrite}）。
	 */
	adminActionId: string | null;
	/** 请求作用在哪个项目里；账号类接口不属于项目，没有。不属于项目的接口（system）不会带出 Access。 */
	project: ProjectId | null;
	/** 有用户的凭据：用户在这个项目里的角色（平台管理员不是成员时为 null）；其余为 null。 */
	role: ProjectRole | null;
	/** 这次请求有效的范围：令牌的范围和用户此刻的范围的交集。Agent 凭据、任务凭据不走范围表，是空的。 */
	scopes: readonly Scope[];
	/**
	 * 批准执行（#496）时批准放开的 Agent：批准的是「用没勾选的 Agent」，重放的触发在会话的勾选之外只多用这几台。其余凭据没有。
	 */
	approvedAgents?: readonly string[];
}

/**
 * 检查的结果：通过时带出身份（不带凭据、带共享令牌时为 null，照旧放行），拒绝时带 HTTP 状态和原因。
 * `setCookie` 是要随响应下发的 `Set-Cookie`：登录用了一段时间之后续期（空闲期限顺延，浏览器上的 Cookie 也跟着续），
 * 或者带来的登录 Cookie 已经失效时让浏览器删掉它（不然失效的 Cookie 会让每个请求都是 401）。
 */
export type AccessResult =
	| { ok: true; access: Access | null; setCookie?: string }
	| {
			ok: false;
			status: 400 | 401 | 403 | 404;
			code: string;
			message: string;
			setCookie?: string;
			/**
			 * 会话令牌越权、但可以批准（#496）：请求不拒绝，存成一条待批准的操作（`message` 是越权的原因）。`access` 是会话令牌的身份
			 * （发起人此刻有这项权限才给）。只有声明了 `approvable` 的接口会带它。
			 */
			approvable?: { kind: ApprovableKind; access: Access };
	  };

/** 一个请求里和检查有关的部分。 */
export interface AccessRequest {
	route: Pick<RouteDef, "method" | "path" | "effect" | "resource" | "creates" | "removes"> & {
		approvable?: ApprovableKind | undefined;
	};
	/**
	 * 批准执行的票据（#496）：待批准的操作被批准之后，控制面在进程内重放原请求时带上（{@link AccessGuard.issueApproval} 造的）。
	 * 外面的请求带来的认不出，401。
	 */
	approval?: string | undefined;
	/** 路径参数（解析前的字符串）。 */
	params: Record<string, string | undefined>;
	/** 查询参数（解析前）：项目写在查询参数里的接口（过渡，#565）要看它。 */
	query?: Record<string, unknown> | undefined;
	/** `Authorization` 请求头。 */
	authorization?: string | undefined;
	/** `Cookie` 请求头。 */
	cookie?: string | undefined;
	/** 来源检查要看的请求头（`Sec-Fetch-*`、`Origin`、`Host`），只对带 Cookie 的请求有用（./cross-site.ts）。 */
	fetchSite?: string | undefined;
	fetchMode?: string | undefined;
	fetchDest?: string | undefined;
	origin?: string | undefined;
	host?: string | undefined;
	/** 浏览器看到的是 HTTPS：下发 Cookie 时加 Secure。 */
	secure?: boolean | undefined;
}

/** 登录用了之后，隔多久才把「最后使用时间」写一次库（并续期）：不要每个请求写一次库。 */
export const LOGIN_TOUCH_INTERVAL_MS = 60_000;
/**
 * 令牌的「最后使用时间」隔多久才写一次库：每个令牌每分钟最多写一次。这个时间只用来让人看出一个令牌还在不在用
 * （几分钟的误差不影响判断），而每个请求写一次库，会让每个只读请求都变成写请求；和登录的续期用同一个间隔。
 * 「到没到时间」放在更新语句的条件里（`AccessStore.touchToken`），并发的请求只有一个写成功，不靠进程里的表：
 * 控制面重启之后也不会多写，将来有多个进程也不会各写各的。
 */
export const TOKEN_TOUCH_INTERVAL_MS = 60_000;
/** 登录的空闲期限，默认 12 小时（`SFLY_LOGIN_IDLE_HOURS`）。 */
export const DEFAULT_LOGIN_IDLE_MS = 12 * 3_600_000;

/**
 * 资源不存在、属于别的项目、凭据限定的项目不是这个：一律 404，说法也一样，不透露别的项目里有什么
 * （ADR 0029）。测试按这句话区分「访问检查拒绝的 404」和处理函数自己的 404。
 */
export const ACCESS_NOT_FOUND_MESSAGE = "资源不存在，或不在这个凭据能访问的项目里";

const denied = (status: 400 | 401 | 403 | 404, code: string, message: string): AccessResult => ({
	ok: false,
	status,
	code,
	message,
});
const notFound = () => denied(404, "not_found", ACCESS_NOT_FOUND_MESSAGE);

/**
 * 会话令牌越权、属于可以批准的一种（#496）：接口声明了这一种（`approvable`）时，拒绝里带上「可以批准」和会话令牌的身份，
 * 契约路由把请求存成待批准的操作（202）；没声明的照旧 403。说明是越权的原因。
 */
const approvable = (
	route: AccessRequest["route"],
	kind: ApprovableKind,
	access: Access,
	message: string,
): AccessResult =>
	route.approvable === kind
		? { ok: false, status: 403, code: "forbidden", message, approvable: { kind, access } }
		: denied(403, "forbidden", message);

/**
 * 公共项目只有平台管理员能写（ADR 0029：平台维护的节点包放在公共项目）。项目管理员、项目令牌、会话令牌、Agent 凭据、
 * 共享令牌、不带凭据都不行，限定了别的项目的个人令牌也不行。说清楚原因，不用「资源不存在」的 404：公共项目的存在
 * 不是秘密，被拒绝的人需要知道为什么。
 */
const PUBLIC_WRITE_DENIED =
	"公共项目只有平台管理员能写：需要平台管理员的登录或个人令牌，" +
	"项目管理员、项目令牌、会话令牌、限定了别的项目的令牌、共享令牌和不带凭据的请求都不行";
const writesPublicProject = (project: ProjectId | undefined, route: { effect: string }) =>
	project === PUBLIC_PROJECT && route.effect === "write";

/** 请求里带的凭据原值，来自哪里。 */
type Presented = { from: "bearer" | "cookie"; secret: string };

/**
 * `Authorization: Bearer <令牌>` 优先；没有时看登录 Cookie。写了 `Bearer`（或带了 `sfly_login` Cookie）就是带了凭据：
 * 令牌是空的、格式不对也算，会因为库里没有它而 401，不会退回到别的凭据或不带凭据。
 * 其余的 Authorization 写法（`Basic …`）不是 sfly 的凭据，不认。
 */
function presentedCredential(request: AccessRequest): Presented | undefined {
	const bearer = /^Bearer(?:\s+(.*))?$/is.exec((request.authorization ?? "").trim());
	if (bearer) return { from: "bearer", secret: (bearer[1] ?? "").trim() };
	for (const part of (request.cookie ?? "").split(";")) {
		const [name, ...value] = part.trim().split("=");
		if (name === LOGIN_COOKIE) return { from: "cookie", secret: value.join("=") };
	}
	return undefined;
}

const OUR_TOKEN_PREFIX = new RegExp(
	`(?:${Object.values(TOKEN_PREFIXES).join("|")})[A-Za-z0-9_-]{8,}`,
);

/**
 * `Authorization` 头里有我们的令牌（认得出前缀），却不是 `Bearer <令牌>` 的写法（`Authorization: <令牌>`、`token <令牌>`、
 * `Bearer: <令牌>`……）：写错了请求头的脚本，不能被当作没带凭据而以匿名身份继续写。别的方案（`Basic …`，前面有反向代理做
 * 基本认证的部署）里没有我们的令牌前缀，不在这里，照旧当作没带。放在别的头里（`X-Api-Key`）的管不了。
 */
function malformedAuthorization(request: AccessRequest): boolean {
	const header = (request.authorization ?? "").trim();
	if (header === "" || /^Bearer(?:\s+(.*))?$/is.test(header)) return false;
	return OUR_TOKEN_PREFIX.test(header);
}

const MALFORMED_AUTHORIZATION_MESSAGE =
	"Authorization 头里有 sfly 令牌，但写法不对：要写成 `Authorization: Bearer <令牌>`" +
	"（不是 `Authorization: <令牌>`，也不是 `token <令牌>`）";

/** 解析出的凭据：有用户的（登录、个人令牌、会话令牌）、项目令牌、Agent 凭据、任务凭据；共享令牌单独一种。 */
type Principal =
	| {
			/** `approval`：批准执行（#496），用户是批准人，`sessionId` 是操作所在的会话，没有令牌的范围和限定（`limit` 是操作的项目）。 */
			kind: "login" | "personal" | "session" | "approval";
			user: StoredUser;
			/** 登录的 ID（`logins.id`）；令牌没有。 */
			loginId: string | null;
			/** 令牌的 ID；登录没有。 */
			tokenId: string | null;
			tokenName: string | null;
			/** 会话令牌属于的会话；其余没有。 */
			sessionId: string | null;
			/** 令牌自己的范围（登录没有）。 */
			granted: readonly string[] | undefined;
			/** 令牌限定的项目（登录和没有限定的个人令牌没有）。 */
			limit: ProjectId | null;
	  }
	| {
			kind: "project";
			tokenId: string;
			name: string;
			granted: readonly string[];
			project: ProjectId;
	  }
	| { kind: "agent"; agentName: string; project: ProjectId }
	| { kind: "task"; tokenId: string; name: string; project: ProjectId }
	| { kind: "shared" };

/** 解析出的凭据，以及要不要续期它的 Cookie。 */
interface Resolved {
	principal: Principal | undefined;
	/** 刚把登录续了期：响应要重新下发 Cookie（值就是请求里带来的那个）。 */
	renew?: string;
	/** 是登录 Cookie 但失效了：响应让浏览器删掉它。 */
	clear?: boolean;
}

/**
 * 批准执行的票据（#496）：一条待批准的操作被批准之后，控制面以批准人的身份把原请求在进程内重新走一遍（Fastify 的 `inject`）时用的
 * 凭据。只在进程内由 {@link AccessGuard.issueApproval} 造出、放在内存里：随机 256 位、只能用一次、只认造它时说好的那个接口和路径参数，
 * 不进库、不发给任何人；外面的请求带来的票据认不出（401）。批准人此刻的角色在检查时照常读库（批准到执行之间被降级、移出的，
 * 按新的权限）。
 */
export interface ApprovalGrant {
	/** 批准人的用户 ID：票据用掉时（访问检查里）从库里重新读他此刻的样子，停用了的 401，平台管理员标记按此刻的。 */
	userId: string;
	/** 操作所在的会话和项目：记录里「经」记会话。 */
	sessionId: string;
	project: ProjectId;
	/** 「经」记的名字：会话的说法（和会话令牌的令牌名一样）。 */
	tokenName: string;
	/** 只认这一个接口（`方法 路径模板`）和这些路径参数。 */
	route: string;
	params: Readonly<Record<string, string>>;
	/** 批准的是「用没勾选的 Agent」时（#496）：放开的 Agent，带进身份（`Access.approvedAgents`）。 */
	approvedAgents?: readonly string[];
}

export class AccessGuard {
	/** 还没用掉的批准执行票据（{@link issueApproval}）：票据 → 说好的身份和接口。 */
	readonly #approvals = new Map<string, ApprovalGrant>();

	constructor(
		private readonly deps: {
			store: AccessStore;
			clock: Clock;
			/** Agent 凭据、任务凭据的接口清单；默认是 access-rules.ts 里的（测试可以换成别的路径写法）。 */
			agentRoutes?: Readonly<Record<string, string>>;
			taskRoutes?: Readonly<Record<string, string>>;
			/** 登录的空闲期限（毫秒），默认 12 小时。 */
			loginIdleMs?: number;
			/** 哪些来源算同源（./cross-site.ts）；默认没有配置公开地址，用请求的 Host 兜底。 */
			origins?: OriginRules;
			/** 以旧方式连接的 Agent 的过渡放行；不给时窗口当作已经关上（三条通道也要凭据）。 */
			legacy?: LegacyAgentAccess;
		},
	) {}

	get #idleMs(): number {
		return this.deps.loginIdleMs ?? DEFAULT_LOGIN_IDLE_MS;
	}

	/**
	 * 检查一个请求；返回拒绝的原因，或通过时的身份。
	 *
	 * 公共项目只有平台管理员能写（{@link PUBLIC_WRITE_DENIED}），判的范围：项目写在路径里的写接口（对所有身份，
	 * 不读库），和带凭据的、按 ID 定位的写接口（读库得出项目之后，在 `#checkScoped` 里判）。不带凭据和共享令牌的请求
	 * 除了过渡放行的三条通道（都不是写公共项目）一律 401，所以每一个写公共项目的请求都带了凭据（#494）。
	 */
	async check(request: AccessRequest): Promise<AccessResult> {
		const locator = locatorOf(request.route);
		if (locator === undefined) {
			throw new Error(`${routeKey(request.route)} 认不出项目从哪里得出（启动时应该已经拒绝）`);
		}
		if (request.approval !== undefined) return this.#checkApproval(request, locator);
		// 不属于项目的接口不需要凭据，带了也不看（过期的 Cookie 不该让健康检查和下载安装脚本失败）。
		if (locator.from === "none") return { ok: true, access: null };
		// 写错了写法的令牌：401 并说明正确的写法（登录、初始化、状态、登出本来就不看凭据，照旧）。
		if (malformedAuthorization(request)) {
			const rule =
				locator.from === "account"
					? (ACCOUNT_ROUTES as Record<string, AccountCredential>)[routeKey(request.route)]
					: undefined;
			if (rule !== "anonymous" && rule !== "logout") {
				return denied(401, "unauthorized", MALFORMED_AUTHORIZATION_MESSAGE);
			}
		}
		const offered = presentedCredential(request);
		// 登录 Cookie 是浏览器自动带上的：跨站的请求（有副作用的，或者不是页面导航的）不认它，当作没有登录。
		const crossSite = offered?.from === "cookie" && !this.#sameSite(request);
		const presented = crossSite ? undefined : offered;
		// 登出例外（`#checkLogout`）：它要看到跨站带来的 Cookie，才能把库里的这条登录也注销。
		if (locator.from === "account") return this.#checkAccount(request, presented, offered);
		// 这次写的是公共项目吗：只看路径里的项目，不读库。按 ID 定位的资源（场景、运行、会话…）要读库才知道它在哪个项目里，
		// 在 `#checkScoped` 里判。
		const named =
			locator.from === "path" ? parseProjectId(request.params[locator.param] ?? "") : undefined;
		const publicWrite = writesPublicProject(named, request.route);
		if (presented === undefined) return this.#withoutCredential(request, named, publicWrite);
		const resolved = await this.#resolve(presented);
		const result = await this.#decide(resolved, request, locator, named, publicWrite);
		return withCookie(result, resolved, request, this.#idleMs);
	}

	/**
	 * 造一张批准执行的票据（#496，{@link ApprovalGrant}）：控制面重放原请求时放进请求里（`x-sfly-approval` 请求头），检查时用掉。
	 * 没用掉的（重放没走到访问检查）调用方用完之后 {@link revokeApproval}。
	 */
	issueApproval(grant: ApprovalGrant): string {
		const ticket = randomBytes(32).toString("base64url");
		this.#approvals.set(ticket, grant);
		return ticket;
	}

	/** 去掉一张还没用掉的票据（重放结束了，不管用没用）。 */
	revokeApproval(ticket: string): void {
		this.#approvals.delete(ticket);
	}

	/**
	 * 带着批准执行票据的请求：票据认得出、没用过、接口和路径参数和说好的一样，才以批准人的身份往下查（范围按批准人此刻在项目里的
	 * 角色，和他自己发这个请求一样）；否则 401，不看别的凭据。票据查过就作废，不论结果。
	 */
	async #checkApproval(request: AccessRequest, locator: ProjectLocator): Promise<AccessResult> {
		const grant = this.#approvals.get(request.approval ?? "");
		if (grant === undefined) return denied(401, "unauthorized", "批准执行的凭据无效");
		this.#approvals.delete(request.approval ?? "");
		const sameParams =
			Object.keys(grant.params).length ===
				Object.values(request.params).filter((v) => v !== undefined).length &&
			Object.entries(grant.params).every(([key, value]) => request.params[key] === value);
		if (grant.route !== routeKey(request.route) || !sameParams || locator.from === "none") {
			return denied(401, "unauthorized", "批准执行的凭据无效");
		}
		if (locator.from === "account") return denied(401, "unauthorized", "批准执行的凭据无效");
		// 批准人此刻的样子（签票之后被停用、平台管理员标记变了，都按现在的）：项目里的角色下面照常读库。
		const user = await this.deps.store.user(grant.userId);
		if (user === undefined || user.disabledAt !== null) {
			return denied(401, "unauthorized", "批准人已经被停用，批准执行的凭据无效");
		}
		const principal: Principal = {
			kind: "approval",
			user,
			loginId: null,
			tokenId: null,
			tokenName: grant.tokenName,
			sessionId: grant.sessionId,
			granted: undefined,
			limit: grant.project,
		};
		const named =
			locator.from === "path" ? parseProjectId(request.params[locator.param] ?? "") : undefined;
		const result = await this.#decide(
			{ principal },
			request,
			locator,
			named,
			writesPublicProject(named, request.route),
		);
		if (result.ok && result.access !== null && grant.approvedAgents !== undefined) {
			result.access.approvedAgents = grant.approvedAgents;
		}
		return result;
	}

	async #decide(
		{ principal }: Resolved,
		request: AccessRequest,
		locator: Exclude<ProjectLocator, { from: "none" | "account" }>,
		named: ProjectId | undefined,
		publicWrite: boolean,
	): Promise<AccessResult> {
		if (principal === undefined) {
			return denied(401, "unauthorized", "凭据无效、已过期或已吊销");
		}
		// 共享令牌不对应任何一台 Agent，也不是人：和不带凭据的请求同一套（ADR 0029「一处检查」）。
		if (principal.kind === "shared") return this.#withoutCredential(request, named, publicWrite);
		// 路径参数含 NUL：它不指向任何东西，和不带凭据时一样是 404（契约路由的约定，#212）；
		// 不能往下走：管理员的写记录要把路径参数写进库，NUL 存不进 PostgreSQL 的文本。
		if (Object.values(request.params).some((value) => value?.includes("\u0000"))) {
			return denied(404, "not_found", "路径参数含 NUL 字符，没有对应的资源");
		}
		// Agent 凭据和任务凭据先看接口清单：403 只取决于接口，不取决于资源存不存在、在哪个项目里。
		if (principal.kind === "agent" || principal.kind === "task") {
			return this.#checkProgram(principal, request, locator);
		}
		const memo: Memo = {};
		// 会话令牌的写要看会话能不能写定位到的场景（#495）：得出项目时一起读出勾选，别的请求不读勾选。
		const grantedTo =
			principal.kind === "session" && request.route.effect === "write" ? principal.sessionId : null;
		const project = await this.#projectOf(locator, request.params, memo, grantedTo);
		if (project === undefined) return notFound();
		return this.#checkScoped(principal, request, project, memo);
	}

	#sameSite(request: AccessRequest): boolean {
		return cookieAllowed(
			{
				method: request.route.method,
				fetchSite: request.fetchSite,
				fetchMode: request.fetchMode,
				fetchDest: request.fetchDest,
				origin: request.origin,
				host: request.host,
			},
			this.deps.origins ?? { origins: [], hostFallback: true },
		);
	}

	// ---- 账号类接口：不属于项目，不走范围表，认哪种凭据看 ACCOUNT_ROUTES ----

	async #checkAccount(
		request: AccessRequest,
		presented: Presented | undefined,
		offered: Presented | undefined,
	): Promise<AccessResult> {
		const key = routeKey(request.route);
		const rule: AccountCredential | undefined = (
			ACCOUNT_ROUTES as Record<string, AccountCredential>
		)[key];
		if (rule === undefined) {
			throw new Error(`${key} 是账号类接口，却没有写在 ACCOUNT_ROUTES 里（启动时应该已经拒绝）`);
		}
		// 登录、初始化、状态不要凭据，带了什么都不看：过期的 Cookie 不该让登录页登录不了。
		if (rule === "anonymous") return { ok: true, access: null };
		if (rule === "logout") return this.#checkLogout(offered);
		// 签发个人令牌可以不带凭据：请求体里是账号密码（`sfly login`），由处理函数验证，和登录一样限速。
		if (rule === "login_or_password" && presented === undefined) return { ok: true, access: null };
		if (presented === undefined) return denied(401, "unauthorized", "需要登录");
		// 吊销自己的凭据的接口，停用的用户也认他自己的登录和个人令牌（REVOKE_OWN_ROUTES）。
		const resolved = await this.#resolve(presented, REVOKE_OWN_ROUTES.has(key));
		const { principal } = resolved;
		const refused = (status: 401 | 403, code: string, message: string): AccessResult =>
			withCookie(denied(status, code, message), resolved, request, this.#idleMs);
		if (principal === undefined) return refused(401, "unauthorized", "凭据无效、已过期或已吊销");
		// 停用的用户的个人令牌（走 REVOKE_OWN_ROUTES 才解析得出来）：只有吊销它自己通过，别的一律 401——和已吊销的令牌
		// 分不出来，持有令牌的人不能借状态码看出它是「停用中、仍然有效」。
		if (principal.kind === "personal" && principal.user.disabledAt !== null) {
			const own = key === "DELETE /account/tokens/:id" && request.params.id === principal.tokenId;
			if (!own) return refused(401, "unauthorized", "凭据无效、已过期或已吊销");
		}
		// 登录一直可以；个人令牌只有带 `personal` 的规则认。
		const person =
			principal.kind === "login" || (acceptsPersonal(rule) && principal.kind === "personal")
				? principal
				: undefined;
		if (person === undefined || (person.kind !== "login" && person.kind !== "personal")) {
			return refused(403, "forbidden", wrongAccountCredential(rule));
		}
		if (needsPlatformAdmin(rule) && !person.user.isPlatformAdmin) {
			return refused(403, "forbidden", "只有平台管理员能这样做");
		}
		if (rule === "platform_admin_or_personal" && !personalTokenMayAdminister(person)) {
			return refused(403, "forbidden", PERSONAL_TOKEN_NOT_ADMIN);
		}
		return withCookie(
			{
				ok: true,
				access: {
					credential: person.kind,
					userId: person.user.id,
					name: person.user.displayName,
					tokenName: person.tokenName,
					loginId: person.loginId,
					tokenId: person.tokenId,
					sessionId: null,
					adminActionId: null,
					project: null,
					role: null,
					scopes: [],
				},
			},
			resolved,
			request,
			this.#idleMs,
		);
	}

	/**
	 * 登出：总是放行。请求带着有效的登录 Cookie 就带出身份（处理函数据此注销库里的这一个登录），**不看同源判定**：
	 * 浏览器上的 Cookie 无条件清掉，库里的登录却因为这次请求被当作跨站、公开地址对不上而留着有效，
	 * 拿到这个 Cookie 的人还能继续用；而能带上这个 Cookie 的「不同源」请求只有同站的（SameSite=Lax 挡掉了跨站的写请求），
	 * 它们能做到的只是强迫登出，清 Cookie 本来就是无条件的，服务端多注销一次不增加危害。
	 * 没带 Cookie、带的是令牌、Cookie 已经失效，都没有身份，处理函数只清浏览器上的 Cookie。
	 */
	async #checkLogout(presented: Presented | undefined): Promise<AccessResult> {
		if (presented?.from !== "cookie") return { ok: true, access: null };
		// 停用的用户的登录也要能注销（REVOKE_OWN_ROUTES）：不然启用之后这个登录又能用了。
		const { principal } = await this.#resolve(presented, true);
		if (principal?.kind !== "login") return { ok: true, access: null };
		return {
			ok: true,
			access: {
				credential: "login",
				userId: principal.user.id,
				name: principal.user.displayName,
				tokenName: null,
				loginId: principal.loginId,
				tokenId: null,
				sessionId: null,
				adminActionId: null,
				project: null,
				role: null,
				scopes: [],
			},
		};
	}

	// ---- 解析凭据 ----

	/**
	 * `allowDisabled`：所有者被停用的登录和个人令牌也解析出身份（只有吊销自己的凭据的接口这样用，{@link REVOKE_OWN_ROUTES}）；
	 * 这样解析出的身份不续期、不记最后使用时间。
	 */
	async #resolve(presented: Presented, allowDisabled = false): Promise<Resolved> {
		const hash = hashCredential(presented.secret);
		const now = this.deps.clock.now();
		if (presented.from === "cookie") {
			const login = await this.deps.store.loginByCookieHash(hash);
			const principal = login && loginPrincipal(login, now, allowDisabled);
			if (login === undefined || principal === undefined)
				return { principal: undefined, clear: true };
			if (login.user.disabledAt !== null) return { principal };
			// 用了一段时间之后才写一次库：最后使用时间、空闲期限顺延，浏览器上的 Cookie 也跟着续。
			if (now.getTime() - login.lastUsedAt.getTime() >= LOGIN_TOUCH_INTERVAL_MS) {
				await this.deps.store.touchLogin(login.id, now, new Date(now.getTime() + this.#idleMs));
				return { principal, renew: presented.secret };
			}
			return { principal };
		}
		const token = await this.deps.store.tokenByHash(hash);
		if (token) {
			const principal = tokenPrincipal(token, now, allowDisabled);
			// 用着才记（失效的令牌不记）；一分钟内只写一次，先在内存里判断一下，省得每个请求都发一条更新。
			if (
				principal !== undefined &&
				token.user?.disabledAt == null &&
				(token.lastUsedAt === null ||
					now.getTime() - token.lastUsedAt.getTime() >= TOKEN_TOUCH_INTERVAL_MS)
			) {
				await this.deps.store.touchToken(token.id, now, TOKEN_TOUCH_INTERVAL_MS);
			}
			return { principal };
		}
		const credential = await this.deps.store.agentCredentialByHash(hash);
		return { principal: credential && agentPrincipal(credential) };
	}

	/**
	 * 不带凭据、只带共享令牌的请求（#494）：过渡窗口里以旧方式连接的 Agent 还要用的三条通道按 {@link LegacyAgentAccess} 放行，
	 * 没有身份（`access: null`）；别的一律 401，说明写明怎么带上凭据（写公共项目的说「只有平台管理员能写」）。不读库，不透露路径里的
	 * 项目、资源存不存在。
	 */
	async #withoutCredential(
		request: AccessRequest,
		named: ProjectId | undefined,
		publicWrite: boolean,
	): Promise<AccessResult> {
		const legacy = (LEGACY_AGENT_ROUTES as Readonly<Record<string, LegacyAgentRoute>>)[
			routeKey(request.route)
		];
		if (legacy !== undefined && (await this.#legacyAllows(legacy, request, named))) {
			return { ok: true, access: null };
		}
		if (publicWrite) return denied(401, "unauthorized", PUBLIC_WRITE_DENIED);
		return denied(401, "unauthorized", credentialRequiredMessage(request.route));
	}

	async #legacyAllows(
		rule: LegacyAgentRoute,
		request: AccessRequest,
		named: ProjectId | undefined,
	): Promise<boolean> {
		const access = this.deps.legacy;
		if (access === undefined) return false;
		switch (rule) {
			case "archive": {
				const { name, version } = request.params;
				if (named === undefined || name === undefined || version === undefined) return false;
				return access.archive(named, name, version);
			}
			case "upload":
			case "task_artifacts": {
				const taskId = request.params.id ?? "";
				if (!isUuid(taskId)) return false;
				return rule === "upload" ? access.upload(taskId) : access.taskArtifacts(taskId);
			}
			default:
				return exhaustive(rule);
		}
	}

	// ---- 项目从请求的哪里来 ----

	/**
	 * 请求作用在哪个项目里；资源不存在（或路径里的项目写得不对）时返回 undefined。`grantedTo`：按场景定位时，同一条查询里一起读出
	 * 这个会话有没有勾选这个场景（会话令牌的写才给，见 {@link AccessStore.scenarioOwner}）。
	 */
	async #projectOf(
		locator: Exclude<ProjectLocator, { from: "none" | "account" }>,
		params: AccessRequest["params"],
		memo: Memo = {},
		grantedTo: string | null = null,
	): Promise<ProjectId | undefined> {
		if (locator.from === "path") {
			const value = params[locator.param];
			return value === undefined ? undefined : parseProjectId(value);
		}
		const id = params[locator.param];
		if (id === undefined || !isUuid(id)) return undefined;
		const { store } = this.deps;
		// 对定位的来源穷举：新加一类按 ID 定位的资源（会话…）而忘了在这里写，类型检查会报错，
		// 不会把它的 ID 当任务 ID 去查（#554）。
		switch (locator.from) {
			case "scenario": {
				// 项目和「场景是哪个会话建的、这个会话勾选了没有」是同一行（加一个左连接）：一次读出，会话令牌写场景时核对用
				// （#checkScoped），不再读第二次。
				const owner = await store.scenarioOwner(id, grantedTo);
				memo.scenario =
					owner === undefined ? undefined : { session: owner.sessionId, granted: owner.granted };
				return owner?.projectId;
			}
			case "run": {
				// 项目和「这个运行是哪个会话触发的」是同一行：一次读出，会话令牌取消运行时核对用（#checkScoped），不再读第二次。
				const owner = await store.runOwner(id);
				memo.runSession = owner === undefined ? undefined : owner.sessionId;
				return owner?.projectId;
			}
			case "task":
				return store.projectOfTask(id);
			case "session":
				return store.projectOfSession(id);
			default:
				return exhaustive(locator);
		}
	}

	// ---- Agent 凭据和任务凭据：显式的接口清单 ----

	async #checkProgram(
		principal: Extract<Principal, { kind: "agent" | "task" }>,
		request: AccessRequest,
		locator: Exclude<ProjectLocator, { from: "none" | "account" }>,
	): Promise<AccessResult> {
		const key = routeKey(request.route);
		const routes: Readonly<Record<string, string>> =
			principal.kind === "agent"
				? (this.deps.agentRoutes ?? AGENT_CREDENTIAL_ROUTES)
				: (this.deps.taskRoutes ?? TASK_CREDENTIAL_ROUTES);
		const rule = routes[key];
		if (rule === undefined) {
			return denied(
				403,
				"forbidden",
				`${principal.kind === "agent" ? "Agent 凭据" : "任务凭据"}不能调用这个接口`,
			);
		}
		// 上传产物要看任务派给了哪台 Agent，任务所在的项目也在同一行里：一次查询，不查两遍。
		// ID 不是 UUID 的和不存在一样（404）：不能拿去查 uuid 列，PostgreSQL 会报错，变成 500。
		const taskId = rule === "assigned_task" ? requestTaskId(request) : undefined;
		if (taskId !== undefined && !isUuid(taskId)) return notFound();
		const assignment =
			taskId === undefined ? undefined : await this.deps.store.taskAssignment(taskId);
		const project =
			rule === "assigned_task"
				? assignment?.projectId
				: await this.#projectOf(locator, request.params);
		if (project === undefined) return notFound();
		const access: Access = {
			credential: principal.kind,
			userId: null,
			name: principal.kind === "agent" ? principal.agentName : principal.name,
			tokenName: null,
			loginId: null,
			tokenId: principal.kind === "task" ? principal.tokenId : null,
			sessionId: null,
			adminActionId: null,
			project,
			role: null,
			scopes: [],
		};
		if (rule === "package_archive") {
			// 本项目和公共项目的包（路径里的项目是包所在的项目，ADR 0029「凭据」）。
			return readableProjects(principal.project).includes(project)
				? { ok: true, access }
				: notFound();
		}
		if (rule === "project_task") {
			return project === principal.project ? { ok: true, access } : notFound();
		}
		// assigned_task：任务是派给这台 Agent 的。
		const mine =
			assignment !== undefined &&
			assignment.projectId === principal.project &&
			principal.kind === "agent" &&
			assignment.agentName === principal.agentName;
		return mine ? { ok: true, access } : notFound();
	}

	// ---- 有用户的凭据和项目令牌：范围表 ----

	async #checkScoped(
		principal: Exclude<Principal, { kind: "agent" | "task" | "shared" }>,
		request: AccessRequest,
		project: ProjectId,
		memo: Memo = {},
	): Promise<AccessResult> {
		const { route } = request;
		const needed = requiredScope(route);
		// 公共项目任何凭据都能读它（节点包）：不看限定的项目，也不要求是成员。
		const publicRead =
			project === PUBLIC_PROJECT && route.effect === "read" && route.resource.kind === "package";
		const limit = principal.kind === "project" ? principal.project : principal.limit;
		if (writesPublicProject(project, route)) {
			// 平台管理员本人的登录或个人令牌（令牌没有限定别的项目）才能写公共项目。
			const platformAdmin =
				(principal.kind === "login" || principal.kind === "personal") &&
				principal.user.isPlatformAdmin &&
				(limit === null || limit === PUBLIC_PROJECT);
			if (!platformAdmin) return denied(403, "forbidden", PUBLIC_WRITE_DENIED);
		}
		if (!publicRead && limit !== null && limit !== project) return notFound();

		let role: ProjectRole | null = null;
		let scopes: Scope[];
		/**
		 * 平台管理员的用户 ID，以及他作为成员本来就有的范围（不是成员时没有）：这次写要是靠平台管理员的权限才通过
		 * （不是成员，或成员的角色没有这个范围），要留记录。
		 */
		let admin: { userId: string; memberScopes: Scope[] } | null = null;
		if (principal.kind === "project") {
			// 项目令牌不能带「管理」：成员、角色、Agent 和它的凭据、飞书机器人的管理只能由人做（库里写了也不认）。
			scopes = effectiveScopes(PROJECT_TOKEN_SCOPES, principal.granted);
		} else {
			const { user } = principal;
			role = (await this.deps.store.role(project, user.id)) ?? null;
			if (user.isPlatformAdmin) {
				// 平台管理员在每个项目里都有项目管理员的权限；项目要真的存在。
				if (role === null && !(await this.deps.store.projectExists(project))) return notFound();
				admin = {
					userId: user.id,
					// 他作为成员本来就有的范围：同一个算法，不当平台管理员算。
					memberScopes: effectiveScopes(
						userScopes({ isPlatformAdmin: false }, role),
						principal.granted,
					),
				};
				scopes = effectiveScopes(userScopes(user, role), principal.granted);
			} else if (role === null) {
				if (!publicRead) return notFound();
				scopes = effectiveScopes(["read"], principal.granted);
			} else {
				scopes = effectiveScopes(userScopes(user, role), principal.granted);
			}
		}

		const access: Access = {
			credential: principal.kind,
			userId: principal.kind === "project" ? null : principal.user.id,
			name: principal.kind === "project" ? principal.name : principal.user.displayName,
			tokenName:
				principal.kind === "login"
					? null
					: principal.kind === "project"
						? principal.name
						: principal.tokenName,
			loginId: principal.kind === "login" ? principal.loginId : null,
			tokenId: principal.kind === "login" ? null : principal.tokenId,
			// 批准执行（#496）也记会话：由此产生的记录「经」记会话，成果清单按它列。
			sessionId:
				principal.kind === "session" || principal.kind === "approval" ? principal.sessionId : null,
			adminActionId: null,
			project,
			role,
			scopes,
		};
		// 只认人的登录的接口（签发项目令牌：令牌不能签发令牌）：先于范围检查，说明的是凭据的种类。
		const loginOnly = (LOGIN_ONLY_ROUTES as Record<string, string>)[routeKey(route)];
		if (loginOnly !== undefined && principal.kind !== "login") {
			return denied(403, "forbidden", loginOnly);
		}
		if (needed === null) {
			return denied(
				403,
				"forbidden",
				"没有人和程序（令牌、登录）能调用这个接口：它只给 Agent 凭据",
			);
		}
		if (!scopes.includes(needed)) {
			// 会话令牌的范围里没有「发布」（SESSION_TOKEN_SCOPES）：发起人本人此刻有「发布」、接口可以批准（上传正式版本）时，
			// 不拒绝，存成待批准的操作（#496），等有「发布」的人批准。发起人自己也没有「发布」的照旧 403。
			if (
				principal.kind === "session" &&
				needed === "publish" &&
				userScopes(principal.user, role).includes("publish")
			) {
				return approvable(
					route,
					"publish",
					access,
					"会话令牌不能直接发布正式版本：要有「发布」范围的人批准",
				);
			}
			return denied(
				403,
				"forbidden",
				`缺少「${SCOPE_LABELS[needed]}」范围：${routeKey(route)} 需要它`,
			);
		}
		// 只有人能做的写（`writeNeedsPerson`，范围表里的 `humanOnly`，ADR 0032）：范围够也不行。只有登录和个人令牌算人，
		// 别的凭据一律拒绝：项目令牌没有用户，建出来的会话没有发起人；会话令牌是助手干活用的，不能建会话、替人发话、
		// 停掉会话、改会话的勾选（ADR 0027，#495）；以后新种类的凭据默认也不行。
		if (writeNeedsPerson(route) && principal.kind !== "login" && principal.kind !== "personal") {
			// 说明按「是什么凭据、做的是什么」写准：会话令牌对会话只有读；别的人才能做的写（例如项目令牌的签发和吊销）不能说成
			// 「对会话」。
			const onSession = route.resource.kind === "session" || route.creates === "session";
			const who = principal.kind === "session" ? "会话令牌" : "项目令牌";
			return denied(
				403,
				"forbidden",
				principal.kind === "session" && onSession
					? "会话令牌对会话只有读：不能建会话、发话、停止和改勾选"
					: `${who}不能做这件事：它只有人能做（登录的用户或个人令牌）`,
			);
		}
		// 其余只有人能做的写（我的开发 Agent：开发 Agent 的凭据记在这个用户名下，名字里带着他的登录名）：会话令牌也不行，
		// 它是代用户干活的，不能替他注册；会话这一类上面已经单独说了。
		if (principal.kind === "session" && writeNeedsPerson(route)) {
			return denied(
				403,
				"forbidden",
				"这个接口只认有用户的人的凭据（登录、个人令牌）：会话令牌和项目令牌不能用它",
			);
		}
		// 会话令牌只能访问自己的会话（ADR 0029 范围表的会话构建一行「定位到的会话：只能是令牌自己的会话」，#795）：定位到会话的接口
		// （读会话、事件、登记和列出会话构建），路径里的会话不是令牌所属的会话时拒绝。读也拦：同一个项目里别的会话的对话和会话构建
		// 不归这个会话管。
		if (principal.kind === "session" && route.resource.kind === "session") {
			const target = route.resource.target;
			if (
				typeof target === "object" &&
				"params" in target &&
				request.params[target.params] !== principal.sessionId
			) {
				return denied(403, "forbidden", "会话令牌只能访问它自己的会话");
			}
		}
		if (principal.kind === "session" && route.effect === "write") {
			// 会话令牌按勾选收窄（#495）：场景的写只限会话自己建的和勾选了的场景（下面）。可以用的 Agent、可以发消息的机器人的勾选
			// 已经记下，触发准入和入队判断在 #495 的后续部分接上；在那之前，会话触发的运行还能往项目里任何 Agent 派任务。
			// 待批准的操作（越出勾选时等人批准，而不是直接拒绝）在 #496。
			const target = route.resource.target;
			// 定位到一个场景的写（路径参数是场景 ID）：改场景、挂在场景下的运行预设和关注项、归档、复制、触发。
			const scenarioParam =
				route.resource.kind === "scenario" && typeof target === "object" && "params" in target
					? target.params
					: undefined;
			const onScenario = scenarioParam !== undefined;
			// 场景是哪个会话建的、这个会话勾选了没有：得出项目时已经一起读过（`memo.scenario`），没有才另读。
			const scenario = async () => {
				if (memo.scenario !== undefined || scenarioParam === undefined) return memo.scenario;
				const owner = await this.deps.store.scenarioOwner(
					request.params[scenarioParam] ?? "",
					principal.sessionId,
				);
				return owner && { session: owner.sessionId, granted: owner.granted };
			};
			// 删除和归档：只放开这个会话自己建的场景（勾选的不算：勾选是借来改的，不是它的），其余不行。依据是场景上记的会话。
			if (route.removes === true) {
				if (!onScenario) return denied(403, "forbidden", "会话令牌不能删除这类资源");
				const owned = await scenario();
				if (owned === undefined) return notFound();
				if (owned.session !== principal.sessionId) {
					return denied(403, "forbidden", "会话令牌只能删除或归档这个会话自己建的场景");
				}
			} else if (onScenario && route.creates === undefined) {
				// 改一个已有的场景（保存版本、改设置、运行预设、关注项……，挂在场景下、定位到场景的写）：场景是这个会话建的，
				// 或者在它的勾选里。复制场景、触发运行（声明了 `creates`）只读定位到的场景，不查。
				const owned = await scenario();
				if (owned === undefined) return notFound();
				if (owned.session !== principal.sessionId && !owned.granted) {
					// 可以批准（#496）：发起人此刻有「编辑」（上面的范围检查已经是令牌和他的角色的交集），存成待批准的操作。
					return approvable(
						route,
						"scenario",
						access,
						"会话令牌只能改它自己建的和勾选了的场景：请在会话页勾选这个场景",
					);
				}
			}
			// 取消（写一个已有的运行）：只放行这个会话自己触发的运行。依据是运行上记的会话，不是对话里的说法。
			if (
				route.resource.kind === "run" &&
				route.creates === undefined &&
				typeof target === "object" &&
				"params" in target
			) {
				// 运行是哪个会话触发的：得出项目时已经和项目一起读过（`memo.runSession`，同一行），没有才另读。
				const owner =
					memo.runSession !== undefined
						? memo.runSession
						: await this.deps.store.sessionOfRun(request.params[target.params] ?? "");
				if (owner === undefined) return notFound();
				if (owner !== principal.sessionId) {
					// 可以批准（#496）：发起人此刻有「运行」（上面的范围检查已经是令牌和他的角色的交集），存成待批准的操作。
					return approvable(route, "cancel_run", access, "会话令牌只能取消这个会话自己触发的运行");
				}
			}
		}
		if (admin !== null && route.effect === "write" && !admin.memberScopes.includes(needed)) {
			const target = route.resource.target;
			// 先记、记不上整个请求就失败（不会漏记）；响应的状态码在请求结束时回填（finishAdminWrite）。
			access.adminActionId = await this.deps.store.recordAdminWrite({
				projectId: project,
				userId: admin.userId,
				at: this.deps.clock.now(),
				route: routeKey(route),
				// 和 resourceId 说的是同一个资源：请求定位到的那个（触发运行记场景，不是新建出来的运行）。
				resourceKind: route.resource.kind,
				resourceId:
					typeof target === "object" && "params" in target
						? (request.params[target.params] ?? null)
						: null,
				tokenName: access.tokenName,
				memberRole: role,
			});
		}
		return { ok: true, access };
	}

	/** 平台管理员的写请求结束了：回填响应的状态码。进程在此之前退出的留空，表示结果未知。 */
	async finishAdminWrite(id: string, status: number): Promise<void> {
		await this.deps.store.completeAdminWrite(id, status);
	}
}

/** 一次检查里先读到、后面还要用的东西（同一行不读两次）。 */
interface Memo {
	/** 按运行 ID 定位时，运行是哪个会话触发的（和项目一起读出）：不是会话触发的为 null，运行不存在为 undefined。 */
	runSession?: string | null | undefined;
	/**
	 * 按场景 ID 定位时（和项目一起读出）：建它的会话（不是会话建的为 null），以及发请求的会话令牌勾选了没有（只有会话令牌的写才读，
	 * 别的请求是 false）。场景不存在为 undefined。
	 */
	scenario?: { session: string | null; granted: boolean } | undefined;
}

const requestTaskId = (request: AccessRequest): string => {
	const target = request.route.resource.target;
	const name = typeof target === "object" && "params" in target ? target.params : "id";
	return request.params[name] ?? "";
};

function loginPrincipal(
	login: StoredLogin,
	now: Date,
	allowDisabled = false,
): Principal | undefined {
	if (login.revokedAt !== null || login.idleExpiresAt <= now) return undefined;
	if (login.user.disabledAt !== null && !allowDisabled) return undefined;
	return {
		kind: "login",
		user: login.user,
		loginId: login.id,
		tokenId: null,
		tokenName: null,
		sessionId: null,
		granted: undefined,
		limit: null,
	};
}

function tokenPrincipal(
	token: StoredToken,
	now: Date,
	allowDisabled = false,
): Principal | undefined {
	if (token.revokedAt !== null || (token.expiresAt !== null && token.expiresAt <= now)) {
		return undefined;
	}
	// 所有者被停用：拒绝；只有吊销自己的凭据的接口认他的个人令牌（会话令牌等别的种类仍然拒绝）。
	if (token.user !== null && token.user.disabledAt !== null) {
		if (!(allowDisabled && token.kind === "personal")) return undefined;
	}
	switch (token.kind) {
		case "personal":
			return token.user === null
				? undefined
				: {
						kind: "personal",
						user: token.user,
						loginId: null,
						tokenId: token.id,
						tokenName: token.name,
						sessionId: null,
						granted: token.scopes,
						limit: token.projectId,
					};
		case "session":
			// 会话令牌要有用户、项目和会话（库里的约束保证；缺哪个都不放行）。范围的上限是
			// {@link SESSION_TOKEN_SCOPES}：令牌行里写了发布、管理也不认。
			// 取令牌时联表核对（#547）：令牌的项目、发起人和它所属的会话对得上、会话没有结束；对不上、已结束的当作不认识的
			// 令牌（401）。已结束的会话，它的令牌从此无效。
			return token.user === null ||
				token.projectId === null ||
				token.sessionId === null ||
				token.session === null ||
				token.session.projectId !== token.projectId ||
				token.session.createdByUserId !== token.user.id ||
				token.session.status === "ended"
				? undefined
				: {
						kind: "session",
						user: token.user,
						loginId: null,
						tokenId: token.id,
						tokenName: token.name,
						sessionId: token.sessionId,
						granted: token.scopes.filter((scope) =>
							(SESSION_TOKEN_SCOPES as readonly string[]).includes(scope),
						),
						limit: token.projectId,
					};
		case "project":
			return token.projectId === null
				? undefined
				: {
						kind: "project",
						tokenId: token.id,
						name: token.name,
						granted: token.scopes,
						project: token.projectId,
					};
		case "task":
			// 任务凭据只在这次任务尝试还在 Agent 手上的时候有效（结束、取消、租约过期之后失效）。
			return token.projectId === null || token.taskActive !== true
				? undefined
				: { kind: "task", tokenId: token.id, name: token.name, project: token.projectId };
	}
}

function agentPrincipal(credential: StoredAgentCredential): Principal | undefined {
	if (credential.revokedAt !== null) return undefined;
	// 开发 Agent 的凭据记在编辑者名下：用户被停用，它随之失效（ADR 0029「用户、项目与角色」：停用时他的全部凭据立即失效）。
	if (credential.user !== null && credential.user.disabledAt !== null) return undefined;
	if (credential.kind === "shared") return { kind: "shared" };
	return credential.agentName === null
		? undefined
		: { kind: "agent", agentName: credential.agentName, project: credential.projectId };
}

/** 把续期、清除 Cookie 的 `Set-Cookie` 加到结果上（只在登录 Cookie 的请求上有）。 */
function withCookie(
	result: AccessResult,
	resolved: Resolved,
	request: AccessRequest,
	idleMs: number,
): AccessResult {
	const secure = request.secure ?? false;
	if (resolved.renew !== undefined && result.ok) {
		return { ...result, setCookie: loginCookieHeader(resolved.renew, idleMs / 1000, { secure }) };
	}
	if (resolved.clear && !result.ok) {
		return { ...result, setCookie: clearLoginCookieHeader({ secure }) };
	}
	return result;
}
