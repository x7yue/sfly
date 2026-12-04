// 项目和成员的接口（契约在 packages/schema/src/http/projects.ts，ADR 0029「用户、项目与角色」，#499）。
// 走到这里的请求已经过了访问检查：列项目、建项目是账号类接口（登录或个人令牌，`access` 有用户；建项目只有平台管理员）；其余定位到路径里的 `:project`
// （项目存在、凭据属于它），范围够（列成员和平台管理员的操作记录「读」，其余「管理」），写的凭据是人。规则（最后一位项目管理员）在 src/projects/project-members.ts。
import {
	type AdminActionView,
	type ProjectMember,
	type ProjectView,
	projectsApi,
} from "@sfly/schema";
import type { FastifyReply, FastifyRequest } from "fastify";
import { noteAdminDone } from "../auth/access-result.js";
import type { AccountService } from "../auth/accounts.js";
import {
	type AdminActionLog,
	type AdminActionRecord,
	decodeAdminActionCursor,
	encodeAdminActionCursor,
} from "../projects/admin-action-log.js";
import { type ProjectId, pathProject } from "../projects/project-id.js";
import type { MemberRecord, ProjectEntry, ProjectMembership } from "../projects/project-members.js";
import { contractRoute } from "./contract-route.js";
import { sendError } from "./errors.js";

const memberView = (member: MemberRecord): ProjectMember => ({
	user_id: member.userId,
	login_name: member.loginName,
	display_name: member.displayName,
	role: member.role,
	disabled: member.disabled,
	joined_at: member.joinedAt.toISOString(),
});

const adminActionView = (record: AdminActionRecord): AdminActionView => ({
	id: record.id,
	at: record.at.toISOString(),
	user: { login_name: record.loginName, display_name: record.displayName },
	route: record.route,
	resource_kind: record.resourceKind,
	resource_id: record.resourceId,
	token_name: record.tokenName,
	member_role: record.memberRole,
	status: record.status,
	done: record.done,
});

const LAST_ADMIN_MESSAGE =
	"这是项目里最后一位项目管理员：先让另一位成员当项目管理员，再移除或降级他";

function changeRefused(
	reply: FastifyReply,
	reason: "user_not_found" | "member_not_found" | "last_project_admin",
	loginName: string,
): FastifyReply {
	switch (reason) {
		case "user_not_found":
			return sendError(reply, 404, "user_not_found", `没有登录名是 ${loginName} 的用户`);
		case "member_not_found":
			return sendError(reply, 404, "member_not_found", `${loginName} 不是这个项目的成员`);
		case "last_project_admin":
			return sendError(reply, 409, "last_project_admin", LAST_ADMIN_MESSAGE);
	}
}

export function registerProjectRoutes(
	app: Parameters<typeof contractRoute>[0],
	{
		membership,
		accounts,
		adminActions,
	}: { membership: ProjectMembership; accounts: AccountService; adminActions: AdminActionLog },
): void {
	/** 账号类接口的身份：用户和他用的个人令牌（登录没有）。 */
	const requester = async (raw: FastifyRequest) => {
		const access = raw.access;
		const user = access?.userId == null ? undefined : await accounts.findUser(access.userId);
		return access == null || user === undefined
			? undefined
			: { user, tokenId: access.tokenId, tokenName: access.tokenName };
	};
	const projectView = (entry: ProjectEntry): ProjectView => ({
		id: entry.id,
		display_name: entry.displayName,
		role: entry.role,
		scopes: entry.scopes,
	});

	contractRoute(app, projectsApi.list, async (_request, reply, raw) => {
		const who = await requester(raw);
		if (who === undefined) return sendError(reply, 401, "unauthorized", "凭据无效、已过期或已吊销");
		return { projects: (await membership.listFor(who)).map(projectView) };
	});

	contractRoute(app, projectsApi.create, async ({ body }, reply, raw) => {
		const who = await requester(raw);
		if (who === undefined) return sendError(reply, 401, "unauthorized", "凭据无效、已过期或已吊销");
		const id = body.id as ProjectId;
		const outcome = await membership.create({
			id,
			displayName: body.display_name,
			admin: body.admin,
			creator: { userId: who.user.id, tokenName: who.tokenName },
		});
		if (!outcome.ok) {
			return outcome.reason === "project_exists"
				? sendError(reply, 409, "project_exists", `已经有标识是 ${id} 的项目：换一个标识`)
				: sendError(reply, 404, "user_not_found", `没有登录名是 ${body.admin} 的用户`);
		}
		const created = (await membership.listFor(who)).find((entry) => entry.id === id);
		if (created === undefined) throw new Error("建好的项目不在建项目的人的列表里");
		return reply.code(201).send(projectView(created));
	});

	contractRoute(app, projectsApi.rename, async ({ params, body }, reply, raw) => {
		const project = pathProject(params);
		const renamed = await membership.rename(project, body.display_name);
		if (renamed === undefined) return sendError(reply, 404, "not_found", "没有这个项目");
		// 改成和原来一样的显示名不算做了什么。
		await noteAdminDone(raw.access, () =>
			renamed.previous === renamed.displayName
				? undefined
				: { kind: "project_renamed", from: renamed.previous, display_name: renamed.displayName },
		);
		const { role, scopes } = inProject(raw);
		return { id: project, display_name: renamed.displayName, role, scopes: [...scopes] };
	});

	contractRoute(app, projectsApi.listMembers, async ({ params }) => ({
		members: (await membership.members(pathProject(params))).map(memberView),
	}));

	contractRoute(app, projectsApi.putMember, async ({ params, body }, reply, raw) => {
		const outcome = await membership.put(pathProject(params), params.login_name, body.role);
		if (!outcome.ok) return changeRefused(reply, outcome.reason, params.login_name);
		const { member, previous } = outcome;
		await noteAdminDone(raw.access, () =>
			previous === null
				? { kind: "member_added", login_name: member.loginName, role: member.role }
				: {
						kind: "member_role_changed",
						login_name: member.loginName,
						from: previous,
						role: member.role,
					},
		);
		return memberView(member);
	});

	contractRoute(app, projectsApi.removeMember, async ({ params }, reply, raw) => {
		const outcome = await membership.remove(pathProject(params), params.login_name);
		if (!outcome.ok) return changeRefused(reply, outcome.reason, params.login_name);
		const { member } = outcome;
		await noteAdminDone(raw.access, () => ({
			kind: "member_removed",
			login_name: member.loginName,
			role: member.role,
		}));
		return reply.code(204).send();
	});

	contractRoute(app, projectsApi.adminActions, async ({ params, query }, reply) => {
		const before = query.before === undefined ? undefined : decodeAdminActionCursor(query.before);
		if (query.before !== undefined && !before) {
			return sendError(reply, 400, "invalid_request", "游标不是之前返回的 before");
		}
		const page = await adminActions.page(pathProject(params), { before, limit: query.limit });
		if (!page) return sendError(reply, 400, "invalid_request", "游标不是之前返回的 before");
		const last = page.records.at(-1);
		return {
			actions: page.records.map(adminActionView),
			before: page.more && last ? encodeAdminActionCursor(last) : null,
		};
	});
}

/** 项目内的接口走范围表：`access` 一定有项目。 */
function inProject(request: FastifyRequest) {
	const access = request.access;
	if (access?.project == null) {
		throw new Error("项目的接口没有拿到项目（访问检查应该已经拒绝）");
	}
	return access;
}
