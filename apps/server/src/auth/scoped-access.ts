// 访问检查里有用户的凭据和项目令牌这一支（./access-guard.ts）：按范围表、成员的角色判断。
import type { Clock } from "../clock.js";
import type { ProjectRole } from "../db/schema.js";
import { type ProjectId, PUBLIC_PROJECT } from "../projects/project-id.js";
import {
	type Access,
	type AccessRequest,
	type AccessResult,
	approvable,
	denied,
	notFound,
	PUBLIC_WRITE_DENIED,
	writesPublicProject,
} from "./access-result.js";
import { LOGIN_ONLY_ROUTES, routeKey } from "./access-rules.js";
import type { AccessStore } from "./access-store.js";
import type { Principal } from "./principal.js";
import {
	effectiveScopes,
	PROJECT_TOKEN_SCOPES,
	requiredScope,
	SCOPE_LABELS,
	type Scope,
	userScopes,
	writeNeedsPerson,
} from "./scopes.js";

// ---- 有用户的凭据和项目令牌：范围表 ----

export async function checkScoped(
	deps: { store: AccessStore; clock: Clock },
	principal: Exclude<Principal, { kind: "agent" | "task" | "shared" }>,
	request: AccessRequest,
	project: ProjectId,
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
		role = (await deps.store.role(project, user.id)) ?? null;
		if (user.isPlatformAdmin) {
			// 平台管理员在每个项目里都有项目管理员的权限；项目要真的存在。
			if (role === null && !(await deps.store.projectExists(project))) return notFound();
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
		return denied(403, "forbidden", "没有人和程序（令牌、登录）能调用这个接口：它只给 Agent 凭据");
	}
	if (!scopes.includes(needed)) {
		// 会话令牌的范围里没有「发布」（SESSION_TOKEN_SCOPES）：发起人本人此刻有「发布」、接口可以批准（上传正式版本）时，
		// 不拒绝，存成待批准的操作（#496），等有「发布」的人批准。发起人自己也没有「发布」的照旧 403。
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
	// 别的凭据一律拒绝：项目令牌没有用户；以后新种类的凭据默认也不行。
	if (writeNeedsPerson(route) && principal.kind !== "login" && principal.kind !== "personal") {
	// （读会话、事件、登记和列出会话构建），路径里的会话不是令牌所属的会话时拒绝。读也拦：同一个项目里别的会话的对话和会话构建
		// 待批准的操作（越出勾选时等人批准，而不是直接拒绝）在 #496。
		const target = route.resource.target;
		// 定位到一个场景的写（路径参数是场景 ID）：改场景、挂在场景下的运行预设和关注项、归档、复制、触发。
		const scenarioParam =
				// 可以批准（#496）：发起人此刻有「编辑」（上面的范围检查已经是令牌和他的角色的交集），存成待批准的操作。
				return approvable(
					route,
				// 可以批准（#496）：发起人此刻有「运行」（上面的范围检查已经是令牌和他的角色的交集），存成待批准的操作。
				return approvable(route, "cancel_run", access, "会话令牌只能取消这个会话自己触发的运行");
			}
		}
		// 说明按「是什么凭据」写准：项目令牌是服务账号。
		return denied(403, "forbidden", "项目令牌不能做这件事：它只有人能做（登录的用户或个人令牌）");
	}
	if (admin !== null && route.effect === "write" && !admin.memberScopes.includes(needed)) {
		const target = route.resource.target;
		// 先记、记不上整个请求就失败（不会漏记）；响应的状态码在请求结束时回填（finishAdminWrite）。
		access.adminActionId = await deps.store.recordAdminWrite({
			projectId: project,
			userId: admin.userId,
			at: deps.clock.now(),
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

export type { Memo };
