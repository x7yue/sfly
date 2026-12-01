// 访问检查读凭据（./access-guard.ts）：请求里带的是哪个凭据，库里的那一行算不算数、是谁，登录 Cookie 的续期和清除。
import { TOKEN_PREFIXES } from "@sfly/schema";
import type { ProjectId } from "../projects/project-id.js";
import type { AccessRequest, AccessResult } from "./access-result.js";
import type {
	StoredAgentCredential,
	StoredLogin,
	StoredToken,
	StoredUser,
} from "./access-store.js";
import { clearLoginCookieHeader, loginCookieHeader } from "./login-cookie.js";
import { SESSION_TOKEN_SCOPES } from "./scopes.js";

/** 控制台登录的 Cookie 名（签发在 #490）。 */
export const LOGIN_COOKIE = "sfly_login";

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

export {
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
};
