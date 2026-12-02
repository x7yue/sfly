// 契约路由上的一处访问检查（ADR 0029「一处检查」）：解析凭据，按接口的声明得出项目，查归属，查范围。
// 不依赖 Fastify：输入是凭据和接口的声明，输出是「谁、哪个项目、允许还是拒绝、拒绝的原因」，读数据走 {@link AccessStore}。
//
// 不带凭据的请求一律 401（#494），公开的接口（`system`）和账号类里不看凭据的（登录、初始化、状态、登出）除外；带共享令牌的
// HTTP 请求和不带凭据的走同一套（共享令牌不对应任何一台 Agent，也不是人）。过渡窗口里只放行以旧方式连接的 Agent 还要用的三条通道
// （{@link LEGACY_AGENT_ROUTES}，判断在 {@link LegacyAgentAccess}）。带了凭据就一定检查：库里没有的、过期的、吊销的、用户停用的，
// 一律 401。一处例外：吊销自己的凭据的三个接口，停用的用户的登录和个人令牌也认（{@link REVOKE_OWN_ROUTES}，#578），只能用来吊销自己的凭据。
import { randomBytes } from "node:crypto";
import type { AdminActionDone } from "@sfly/schema";
import type { Clock } from "../clock.js";
import { type ProjectId, parseProjectId, readableProjects } from "../projects/project-id.js";
import { isUuid } from "../util/uuid.js";
import {
	type Access,
	type AccessRequest,
	type AccessResult,
	denied,
	notFound,
	PUBLIC_WRITE_DENIED,
	writesPublicProject,
} from "./access-result.js";
import {
	ACCOUNT_ROUTES,
	type AccountCredential,
	AGENT_CREDENTIAL_ROUTES,
	acceptsPersonal,
	credentialRequiredMessage,
	exhaustive,
	LEGACY_AGENT_ROUTES,
	type LegacyAgentRoute,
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
import type { AccessStore } from "./access-store.js";
import { hashCredential } from "./credential-hash.js";
import { cookieAllowed, type OriginRules } from "./cross-site.js";
import {
	agentPrincipal,
	loginPrincipal,
	MALFORMED_AUTHORIZATION_MESSAGE,
	malformedAuthorization,
	type Presented,
	type Principal,
	presentedCredential,
	type Resolved,
	tokenPrincipal,
	withCookie,
} from "./principal.js";
import { checkScoped, type Memo } from "./scoped-access.js";

export {
	ACCESS_NOT_FOUND_MESSAGE,
	type Access,
	type AccessRequest,
	type AccessResult,
} from "./access-result.js";
export { LOGIN_COOKIE } from "./principal.js";

/**
 * 过渡窗口里以旧方式连接的 Agent 还要用的三条 HTTP 通道（{@link LEGACY_AGENT_ROUTES}，ADR 0029「迁移与过渡」，#494）：
 * 这个请求是不是它们要的。窗口关上（任何一个项目登记了工作台）时一律为 false。实现在 src/agents/legacy-agent-access.ts。
 */
export interface LegacyAgentAccess {
	archive(project: ProjectId, name: string, version: string): Promise<boolean>;
	upload(taskId: string): Promise<boolean>;
	taskArtifacts(taskId: string): Promise<boolean>;
}

/** 登录用了之后，隔多久才把「最后使用时间」写一次库（并续期）：不要每个请求写一次库。 */
export const LOGIN_TOUCH_INTERVAL_MS = 60_000;
/**
 * 令牌的「最后使用时间」隔多久才写一次库：每个令牌每分钟最多写一次。这个时间只用来让人看出一个令牌还在不在用
 * （几分钟的误差不影响判断），而每个请求写一次库，会让每个只读请求都变成写请求；和登录的续期用同一个间隔。
 * 「到没到时间」放在更新语句的条件里（`AccessStore.touchToken`），并发的请求只有一个写成功，不靠进程里的表：
 * 控制面重启之后也不会多写，将来有多个进程也不会各写各的。
 */
const TOKEN_TOUCH_INTERVAL_MS = 60_000;
/** 登录的空闲期限，默认 12 小时（`SFLY_LOGIN_IDLE_HOURS`）。 */
export const DEFAULT_LOGIN_IDLE_MS = 12 * 3_600_000;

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
	 * 不读库），和带凭据的、按 ID 定位的写接口（读库得出项目之后，在 `checkScoped`（./scoped-access.ts）里判）。不带凭据和共享令牌的请求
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
		// 在 `checkScoped`（./scoped-access.ts）里判。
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
		return checkScoped(this.deps, principal, request, project, memo);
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
				// （`checkScoped`），不再读第二次。
				const owner = await store.scenarioOwner(id, grantedTo);
				memo.scenario =
					owner === undefined ? undefined : { session: owner.sessionId, granted: owner.granted };
				return owner?.projectId;
			}
			case "run": {
				// 项目和「这个运行是哪个会话触发的」是同一行：一次读出，会话令牌取消运行时核对用（`checkScoped`），不再读第二次。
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

	/** 平台管理员的写请求结束了：回填响应的状态码和做了什么（#1089）。进程在此之前退出的留空，表示结果未知。 */
	async finishAdminWrite(
		id: string,
		status: number,
		done: AdminActionDone | undefined,
	): Promise<void> {
		await this.deps.store.completeAdminWrite(id, status, done);
	}
}

const requestTaskId = (request: AccessRequest): string => {
	const target = request.route.resource.target;
	const name = typeof target === "object" && "params" in target ? target.params : "id";
	return request.params[name] ?? "";
};
