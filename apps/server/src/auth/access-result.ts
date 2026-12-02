// 访问检查的输入和结果（./access-guard.ts）：一个请求里和检查有关的部分、通过时的身份、拒绝的几种说法。
import type { AdminActionDone, ApprovableKind, RouteDef } from "@sfly/schema";
import type { ProjectRole } from "../db/schema.js";
import { type ProjectId, PUBLIC_PROJECT } from "../projects/project-id.js";
import type { Scope } from "./scopes.js";

/** 凭据是什么种类（ADR 0029「凭据」）：登录 Cookie、个人令牌、项目令牌、会话令牌，以及 Agent 凭据、任务凭据。 */
type CredentialKind = "login" | "personal" | "project" | "session" | "agent" | "task" | "approval";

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
	/**
	 * 这次写做了什么（#1089）：有 `adminActionId` 的请求，写入的那一处做成之后填（{@link noteAdminDone}），请求结束时和状态码一起回填。
	 */
	adminDone?: AdminActionDone;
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
 * 平台管理员的写（有 `adminActionId` 的请求）做成之后，在写入的那一处记下做了什么（#1089），请求结束时和状态码一起存下。
 * 别的请求什么也不做，`done` 也不调（算它可能要多读一次库，只为平台管理员的写读）；`done` 返回 undefined 时不记。
 */
export async function noteAdminDone(
	access: Access | null | undefined,
	done: () => AdminActionDone | undefined | Promise<AdminActionDone | undefined>,
): Promise<void> {
	if (access?.adminActionId == null) return;
	const value = await done();
	if (value !== undefined) access.adminDone = value;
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

export { approvable, denied, notFound, PUBLIC_WRITE_DENIED, writesPublicProject };
