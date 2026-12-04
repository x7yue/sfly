// 「平台管理员的操作」里每条写成人能读的一句（#1089、#1119）：属于项目的每个写接口记哪几种「做了什么」（`AdminActionDone`）。
// 平台管理员（不是成员，或者角色不够）写这些接口时，访问检查记一条 `platform_admin_actions`，处理函数做成之后调 `noteAdminDone`
// 填上这一份。这张表是对照：`checkAdminDoneRoutes` 要求契约里每个属于项目的写接口要么在表里、要么写明原因放行，
// `test/project-admin-actions-http.test.ts` 的最后一条要求表里的每一对（接口、种类）都有用例真的写出来、写出来的也都在表里。
import { AdminActionDone, type RouteDef } from "@sfly/schema";
import { routeKey } from "./access-rules.js";

export type AdminDoneKind = AdminActionDone["kind"];

/**
 * 每个属于项目的写接口做成之后记的种类（一个接口可以有几种：加成员和改角色是同一个接口）。新增属于项目的写接口时：
 * 契约 `AdminActionDone` 加一种（带上对象的名字），处理函数做成之后调 `noteAdminDone`，控制台 `admin-actions.tsx` 加这一种的写法，
 * `project-admin-actions-http.test.ts` 加一条用例，再把接口和种类写进这里。
 */
export const ADMIN_DONE_BY_ROUTE = {
	// 项目和成员
	"PATCH /projects/:project": ["project_renamed"],
	"PUT /projects/:project/members/:login_name": ["member_added", "member_role_changed"],
	"DELETE /projects/:project/members/:login_name": ["member_removed"],
	"PUT /projects/:project/workbench": ["workbench_registered"],
	"PUT /projects/:project/secrets/:name": ["secret_set"],
	"DELETE /projects/:project/secrets/:name": ["secret_deleted"],
	"POST /projects/:project/tokens": ["token_issued"],
	"DELETE /projects/:project/tokens/:id": ["token_revoked"],
	// 场景、版本和运行预设
	"POST /projects/:project/orchestrations": ["scenario_created"],
	"POST /orchestrations/:id/versions": ["scenario_version_saved"],
	"POST /orchestrations/:id/edits": ["scenario_version_saved"],
	"POST /orchestrations/:id/versions/:number/restore": ["scenario_version_saved"],
	"PATCH /orchestrations/:id": ["scenario_updated"],
	"POST /orchestrations/:id/copy": ["scenario_copied"],
	"POST /orchestrations/:id/archive": ["scenario_archived"],
	"POST /orchestrations/:id/unarchive": ["scenario_unarchived"],
	"POST /orchestrations/:id/presets": ["preset_created"],
	"PATCH /orchestrations/:id/presets/:presetId": ["preset_updated"],
	"POST /orchestrations/:id/presets/:presetId/copy": ["preset_copied"],
	"DELETE /orchestrations/:id/presets/:presetId": ["preset_deleted"],
	// 运行
	"POST /orchestrations/:id/runs": ["run_triggered"],
	"POST /runs/:id/cancel": ["run_cancelled"],
	// Agent
	"POST /projects/:project/agents/:name/update-now": ["agent_updated_now"],
	"POST /projects/:project/agents/:name/credentials": ["agent_credential_issued"],
	"DELETE /projects/:project/agents/:name/credentials/:id": ["agent_credential_revoked"],
	"POST /projects/:project/agents/:name/disable": ["agent_disabled"],
	"POST /projects/:project/agents/:name/enable": ["agent_enabled"],
	"POST /projects/:project/dev-agents": ["dev_agent_registered"],
	"DELETE /projects/:project/dev-agents/:name": ["dev_agent_revoked"],
	// 飞书机器人、节点包
	"POST /projects/:project/feishu-bots": ["feishu_bot_created"],
	"PATCH /projects/:project/feishu-bots/:name": ["feishu_bot_webhook_replaced"],
	"DELETE /projects/:project/feishu-bots/:name": ["feishu_bot_removed"],
	"POST /projects/:project/feishu-bots/:name/test": ["feishu_bot_tested"],
	"POST /projects/:project/packages": ["package_published"],
	// 会话
	"POST /projects/:project/sessions": ["session_created"],
	"PATCH /sessions/:id": ["session_project_secrets_changed"],
	"POST /sessions/:id/messages": ["session_message_sent"],
	"POST /sessions/:id/stop": ["session_stopped"],
	"POST /sessions/:id/end": ["session_ended"],
	"PUT /sessions/:id/grants": ["session_grants_replaced"],
	"POST /sessions/:id/grants/add": ["session_grant_changed"],
	"POST /sessions/:id/grants/remove": ["session_grant_changed"],
	"POST /sessions/:id/builds": ["session_build_registered"],
	"POST /sessions/:id/operations/:operation/approve": ["pending_operation_decided"],
	"POST /sessions/:id/operations/:operation/reject": ["pending_operation_decided"],
} as const satisfies Record<string, readonly AdminDoneKind[]>;

/** 属于项目、但平台管理员走不到（访问检查不会为它记平台管理员的操作）的写接口，值是原因。 */
export const ADMIN_DONE_EXEMPT = {
	"PUT /tasks/:id/artifacts/*":
		"上传任务产物：范围表里任务没有写的范围（`task: { write: null }`），人的凭据（包括平台管理员的登录和个人令牌）一律 403，" +
		"只有任务派给的那台 Agent 的 Agent 凭据能上传；Agent 凭据不是平台管理员，不记平台管理员的操作",
} as const satisfies Record<string, string>;

/**
 * 不是属于项目的写接口、却也记「做了什么」的：建项目（账号类接口，检查时项目还不存在）时把别人设成第一位项目管理员，
 * `project-members.ts` 写下的两条在写下时就带着（建了项目、加了成员）。
 */
export const ADMIN_DONE_OUTSIDE_ROUTES = {
	"POST /projects": ["project_created", "member_added"],
} as const satisfies Record<string, readonly AdminDoneKind[]>;

/** 属于项目的写接口：契约里 `effect: "write"`，资源不是账号、也不是平台自身（平台自身的接口只能是只读的）。 */
export const isProjectWrite = (def: Pick<RouteDef, "effect" | "resource">): boolean =>
	def.effect === "write" && def.resource.kind !== "account" && def.resource.kind !== "system";

/** 契约 `AdminActionDone` 的全部种类。 */
export const ADMIN_DONE_KINDS: readonly AdminDoneKind[] = AdminActionDone.options.map(
	(option) => option.shape.kind.value,
);

/**
 * 对照契约检查这张表（`test/admin-done-routes.test.ts` 对 `httpContract` 运行）：每个属于项目的写接口要么写了记哪几种，
 * 要么写明原因放行；表里的接口都还在契约里、是属于项目的写接口；契约的每一种都有地方记。报的每一条写明怎么改。
 */
export function checkAdminDoneRoutes(
	contract: readonly Pick<RouteDef, "method" | "path" | "effect" | "resource">[],
): string[] {
	const byRoute: Readonly<Record<string, readonly AdminDoneKind[]>> = ADMIN_DONE_BY_ROUTE;
	const exempt: Readonly<Record<string, string>> = ADMIN_DONE_EXEMPT;
	const problems: string[] = [];
	const writes = new Set(contract.filter(isProjectWrite).map(routeKey));
	for (const key of writes) {
		if (key in byRoute && key in exempt) {
			problems.push(`${key} 同时在 ADMIN_DONE_BY_ROUTE 和 ADMIN_DONE_EXEMPT 里：只留一处`);
		} else if (!(key in byRoute) && !(key in exempt)) {
			problems.push(
				`${key} 是属于项目的写接口，平台管理员写它时「平台管理员的操作」里只有接口模板：` +
					"契约 AdminActionDone 加一种（带上对象的名字），处理函数做成之后调 noteAdminDone，控制台 admin-actions.tsx 加写法，" +
					"project-admin-actions-http.test.ts 加用例，再写进 apps/server/src/auth/admin-done-routes.ts 的 ADMIN_DONE_BY_ROUTE；" +
					"平台管理员确实走不到的，写进 ADMIN_DONE_EXEMPT 并写明原因",
			);
		}
	}
	for (const [name, table] of [
		["ADMIN_DONE_BY_ROUTE", byRoute],
		["ADMIN_DONE_EXEMPT", exempt],
	] as const) {
		for (const key of Object.keys(table)) {
			if (!writes.has(key)) {
				problems.push(
					`${name} 里的 ${key} 不是契约里属于项目的写接口：接口改名、删掉或者改成了只读，把这一项改掉或删掉`,
				);
			}
		}
	}
	for (const [key, reason] of Object.entries(exempt)) {
		if (reason.trim() === "") problems.push(`ADMIN_DONE_EXEMPT 里的 ${key} 没有写原因`);
	}
	const recorded = new Set<string>([
		...Object.values(byRoute).flat(),
		...Object.values(ADMIN_DONE_OUTSIDE_ROUTES).flat(),
	]);
	for (const kind of ADMIN_DONE_KINDS) {
		if (!recorded.has(kind)) {
			problems.push(
				`契约 AdminActionDone 的 ${kind} 没有哪个接口记它：写进 ADMIN_DONE_BY_ROUTE（不是属于项目的写接口记的，写进 ADMIN_DONE_OUTSIDE_ROUTES），或者从契约里去掉`,
			);
		}
	}
	return problems;
}
