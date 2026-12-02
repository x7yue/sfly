import { SCOPES, type Scope, type TokenView } from "@sfly/schema";

/**
 * 令牌此刻的状态：控制面认的是吊销和过期两条（吊销过的、过期了的令牌立即 401），列表和吊销按钮照这个显示。
 * 吊销优先：吊销是人做的决定，又过期了也说「已吊销」。过期按「到点就失效」，和控制面的比较方向一致。
 */
export type TokenState = "active" | "expired" | "revoked";

export function tokenState(
	token: Pick<TokenView, "revoked_at" | "expires_at">,
	now: number,
): TokenState {
	if (token.revoked_at !== null) return "revoked";
	if (token.expires_at !== null && Date.parse(token.expires_at) <= now) return "expired";
	return "active";
}

/**
 * 列表默认只列有效的令牌，已吊销、已过期的收在下面（#1077）：令牌只吊销、不删除，命令行每登录、登出一次就多一条已吊销的。
 * 两组都保持接口给的先后。
 */
export function splitByState<T extends Pick<TokenView, "revoked_at" | "expires_at">>(
	tokens: readonly T[],
	now: number,
): { live: T[]; past: T[] } {
	const live: T[] = [];
	const past: T[] = [];
	for (const token of tokens) (tokenState(token, now) === "active" ? live : past).push(token);
	return { live, past };
}

/** 项目令牌自己不能带「管理」：成员和角色的管理只能由人做（控制面也会拒绝，签发弹窗里不给选）。 */
const PROJECT_TOKEN_SCOPES: readonly Scope[] = SCOPES.filter((scope) => scope !== "manage");

/** 这一种令牌能签的范围：个人令牌是全部六个，项目令牌是除「管理」之外的五个。签发弹窗的选项和列表的「全部范围」都按它。 */
export const issuableScopes = (kind: "personal" | "project"): readonly Scope[] =>
	kind === "project" ? PROJECT_TOKEN_SCOPES : SCOPES;

/** 范围是这一种令牌能签的全部（个人令牌签发时选「全部范围」、签发人此刻有全部范围时就是这样）：范围一列只写「全部范围」（#1077）。 */
export const hasAllScopes = (kind: "personal" | "project", scopes: readonly string[]): boolean =>
	issuableScopes(kind).every((scope) => scopes.includes(scope));
