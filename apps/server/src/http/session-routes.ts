import {
	type AdminActionDone,
	grantLimitMessage,
	SESSION_SEQ_MAX,
	type SessionDetailResponse,
	type SessionView,
	sessionsApi,
	type TurnOutcome,
} from "@sfly/schema";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { noteAdminDone } from "../auth/access-result.js";
import { credentialRequiredMessage } from "../auth/access-rules.js";
import type { Db } from "../db/database.js";
import { orchestrations } from "../db/schema.js";
import { parseProjectId } from "../projects/project-id.js";
import type { AssistantReadiness } from "../sessions/assistant-readiness.js";
import { FollowOverflowError } from "../sessions/follow.js";
import {
	type GrantChange,
	GrantTargetsNotFoundError,
	grantScopeProblem,
	grantsWith,
	normalizeGrants,
	readGrants,
} from "../sessions/session-grants.js";
import type { Outcome } from "../sessions/session-outcome.js";
import type { SessionService } from "../sessions/session-service.js";
import {
	EMPTY_SESSION_TITLE,
	SessionNotFoundError,
	type SessionRow,
	type SessionStore,
	toListItem,
} from "../sessions/session-store.js";
import type { Sse } from "../sse/sse.js";
import { actorOf } from "./actor.js";
import { contractRoute, contractStream } from "./contract-route.js";
import { sendError } from "./errors.js";

const projectNotFound = (reply: FastifyReply) =>
	sendError(reply, 404, "not_found", "project not found");
const sessionNotFound = (reply: FastifyReply) =>
	sendError(reply, 404, "not_found", "session not found");

/** 勾选的东西不在会话的项目里（或不存在）：404，`details` 按类列出找不到的（#495）。 */
const grantsNotFound = (reply: FastifyReply, error: GrantTargetsNotFoundError) =>
	sendError(reply, 404, "not_found", error.message, error.missing);

/** 这次请求的范围（访问检查得出的）：会话的写接口都经过访问检查，没有身份是接口的声明错了。 */
const scopesOf = (request: FastifyRequest) => {
	if (!request.access)
		throw new Error(`${request.method} ${request.url}：没有经过访问检查得出身份`);
	return request.access.scopes;
};

/** 只有发起人能改勾选（#495）：别人（包括项目管理员、平台管理员）要收回，就停止或结束这个会话。 */
export const GRANTS_CREATOR_ONLY_MESSAGE = "只有发起人能改勾选；要收回请停止或结束会话";

/** 写没有成功：状态码、错误码和说明都是服务给的。 */
const refuse = (reply: FastifyReply, outcome: Extract<Outcome<unknown>, { ok: false }>) =>
	sendError(reply, outcome.status, outcome.code, outcome.message);

export interface SessionRouteDeps {
	db: Db;
	sessions: SessionStore;
	/** 写接口（src/sessions/session-service.ts）。 */
	service: SessionService;
	/** 就绪状态（src/sessions/assistant-readiness.ts），列出会话和读一个会话时带上。 */
	readiness: AssistantReadiness;
	sse: Sse;
}

/**
 * 助手会话（契约见 @sfly/schema 的 sessionsApi，ADR 0027）：列出、读、事件流，以及写接口。
 * 项目不存在、会话不存在（或属于别的项目：访问检查在进处理函数之前已经按会话所在的项目判断过）都是 404。
 * 写接口的发起人是访问检查得出的身份；助手没有配置时返回 503 `assistant_not_configured`，读接口照常。
 * 新建返回 201 和新会话；发话返回这句话的序号；停止返回会话（这一轮的 `turn_end` 由助手服务的事件带回来）。
 */
export function registerSessionRoutes(app: FastifyInstance, deps: SessionRouteDeps): void {
	const { db, sessions, service, readiness, sse } = deps;

	/**
	 * 会话的视图：列表项的字段加项目、就绪状态和在等谁（排队中时有排第几和在等谁）；`lastOutcome` 不给时现读
	 * （读会话那一个接口给它：状态、事件、上一轮的结局取自同一个快照）。
	 */
	const view = async (row: SessionRow, lastOutcome?: TurnOutcome | null): Promise<SessionView> => {
		const queue = await service.queueInfo(row);
		return {
			...toListItem(
				row,
				lastOutcome === undefined ? await sessions.lastOutcome(row.id) : lastOutcome,
				queue.position,
			),
			project: row.projectId,
			readiness: await readiness.get(row.projectId),
			waiting_for: queue.waitingFor,
			grants: await readGrants(db, row.id),
			workdir: sessions.workdirOf(row),
		};
	};

	/**
	 * 平台管理员写了会话：记下是哪个会话和它此刻的标题（第一句话会给会话起标题，所以做成之后再读一次；只为他的写读）。
	 */
	const noteSession = (
		request: FastifyRequest,
		id: string,
		done: (of: { session_id: string; title: string }) => AdminActionDone | Promise<AdminActionDone>,
	) =>
		noteAdminDone(request.access, async () => {
			const row = await sessions.find(id);
			return row === undefined ? undefined : done({ session_id: row.id, title: row.title });
		});
	/** 勾选里一项显示的名字：场景是场景名（找不到时用 ID），Agent、机器人就是名字。 */
	const grantItemName = async (kind: GrantChange["kind"], item: string): Promise<string> => {
		if (kind !== "scenarios") return item;
		const [found] = await db
			.select({ name: orchestrations.name })
			.from(orchestrations)
			.where(eq(orchestrations.id, item));
		return found?.name ?? item;
	};

	contractRoute(app, sessionsApi.list, async ({ params }, reply) => {
		const project = parseProjectId(params.project);
		if (project === undefined || !(await sessions.projectExists(project))) {
			return projectNotFound(reply);
		}
		const { sessions: items, truncated } = await sessions.list(project);
		return { readiness: await readiness.get(project), sessions: items, truncated };
	});

	contractRoute(app, sessionsApi.create, async ({ params, body }, reply, request) => {
		const actor = actorOf(request);
		// 建会话只认用户的凭据（访问检查已经对不带凭据的请求回了 401）：`created_by_user_id` 从凭据取，会话令牌要代他干活。
		// 这是第二道：没有经过访问检查的请求（没有身份）到这里也不能建出一个没有发起人的会话。
		if (actor.userId === null) {
			return sendError(reply, 401, "unauthorized", credentialRequiredMessage(sessionsApi.create));
		}
		const project = parseProjectId(params.project);
		if (project === undefined || !(await sessions.projectExists(project))) {
			return projectNotFound(reply);
		}
		// 勾选（#495）：改的人此刻要有对应的范围（不能借会话放大自己的权限）；在不在项目里由建会话的事务核对。
		const grants = normalizeGrants(body.grants);
		const lacking = grantScopeProblem(scopesOf(request), grants);
		if (lacking !== undefined) return sendError(reply, 403, "forbidden", lacking);
		let created: Awaited<ReturnType<typeof service.create>>;
		try {
			// 没有第一句话（#1134）：建一个空闲的会话，不碰助手服务、不占项目的位置；第一次说话才开始第一轮。
			created =
				body.text === undefined
					? {
							ok: true,
							value: await sessions.createIdle({
								project,
								title: EMPTY_SESSION_TITLE,
								createdBy: actor.name,
								createdByUserId: actor.userId,
								grants,
								useProjectSecrets: body.use_project_secrets ?? false,
							}),
						}
					: await service.create(
							project,
							actor,
							body.text,
							grants,
							body.use_project_secrets ?? false,
						);
		} catch (error) {
			if (error instanceof GrantTargetsNotFoundError) return grantsNotFound(reply, error);
			throw error;
		}
		if (!created.ok) return refuse(reply, created);
		await noteSession(request, created.value.id, (of) => ({ kind: "session_created", ...of }));
		return reply.code(201).send(await view(created.value));
	});

	contractRoute(app, sessionsApi.get, async ({ params, query }, reply) => {
		const found = await sessions.find(params.id);
		if (!found) return sessionNotFound(reply);
		// 状态、事件、上一轮的结局取自同一个快照（`SessionStore.detail`）：分开读，读的当中这一轮结束了，响应是「状态在做、
		// 事件里已经有 turn_end」，页面就永远停在「在做」。
		const snapshot = await sessions.detail(found.id, query.before);
		if (!snapshot) return sessionNotFound(reply);
		const detail: SessionDetailResponse = {
			...(await view(snapshot.row, snapshot.lastOutcome)),
			events: snapshot.events,
			has_more: snapshot.hasMore,
		};
		return detail;
	});

	// 「联调时可以使用项目密钥」（#497）：会话的写要「凭据是人」（ADR 0032，访问检查已经拦下会话令牌和项目令牌）。
	contractRoute(app, sessionsApi.update, async ({ params, body }, reply, request) => {
		const found = await sessions.find(params.id);
		if (!found) return sessionNotFound(reply);
		const updated = await sessions.setUseProjectSecrets(found.id, body.use_project_secrets);
		if (!updated) return sessionNotFound(reply);
		// 改成和原来一样的不算做了什么。
		await noteAdminDone(request.access, () =>
			updated.changed
				? {
						kind: "session_project_secrets_changed",
						session_id: updated.row.id,
						title: updated.row.title,
						use_project_secrets: body.use_project_secrets,
					}
				: undefined,
		);
		return view(updated.row);
	});

	contractStream(app, sse, sessionsApi.events, async ({ params, query }, open, reply, request) => {
		const row = await sessions.find(params.id);
		if (!row) return sessionNotFound(reply);
		open((stream) => {
			// 序号超过 int4 的 Last-Event-ID 和超限的 `after` 一样不合法；流已经打开不能再 400，当作没带。
			const resume = Number(stream.lastEventId);
			const after = Math.max(
				query.after ?? 0,
				Number.isSafeInteger(resume) && resume > 0 && resume <= SESSION_SEQ_MAX ? resume : 0,
			);
			return sessions.follow(
				row.id,
				after,
				{
					emit: (event) => {
						// 持久的事件以序号作 SSE 的事件 ID；不持久的没有 ID，不推进浏览器续传的位置。
						if ("seq" in event) stream.send(event.type, event, event.seq);
						else stream.send(event.type, event);
					},
					drained: () => stream.drained(),
				},
				(error) => {
					// 缓冲溢出是客户端读得太慢，不是服务端的错：关掉流，浏览器按 Last-Event-ID 重连。
					if (error instanceof FollowOverflowError) request.log.warn(error.message);
					else request.log.error(error);
					stream.close();
				},
			);
		});
		return undefined;
	});

	contractRoute(app, sessionsApi.message, async ({ params, body }, reply, request) => {
		const actor = actorOf(request);
		const row = await sessions.find(params.id);
		if (!row) return sessionNotFound(reply);
		// 写的时候会话被删了（新建会话没接住、等结局的那段时间删掉的）：和一开始找不到一样，404。
		try {
			const said = await service.say(row, actor, body.text);
			if (!said.ok) return refuse(reply, said);
			await noteSession(request, row.id, (of) => ({ kind: "session_message_sent", ...of }));
			return said.value;
		} catch (error) {
			if (error instanceof SessionNotFoundError) return sessionNotFound(reply);
			throw error;
		}
	});

	contractRoute(app, sessionsApi.end, async ({ params }, reply, request) => {
		const actor = actorOf(request);
		const row = await sessions.find(params.id);
		if (!row) return sessionNotFound(reply);
		let ended: boolean;
		try {
			const outcome = await service.end(row, actor);
			if (!outcome.ok) return refuse(reply, outcome);
			ended = outcome.value;
		} catch (error) {
			if (error instanceof SessionNotFoundError) return sessionNotFound(reply);
			throw error;
		}
		// 已经结束的再结束（什么都没改）不算做了什么。
		if (ended) await noteSession(request, row.id, (of) => ({ kind: "session_ended", ...of }));
		return view((await sessions.find(row.id)) ?? row);
	});

	contractRoute(app, sessionsApi.grants, async ({ params, body }, reply, request) => {
		const actor = actorOf(request);
		const row = await sessions.find(params.id);
		if (!row) return sessionNotFound(reply);
		// 只有发起人能改（看凭据背后的用户，不看角色）：平台管理员、项目管理员也不行。
		if (row.createdByUserId === null || row.createdByUserId !== actor.userId) {
			return sendError(reply, 403, "forbidden", GRANTS_CREATOR_ONLY_MESSAGE);
		}
		const grants = normalizeGrants(body);
		const lacking = grantScopeProblem(scopesOf(request), grants);
		if (lacking !== undefined) return sendError(reply, 403, "forbidden", lacking);
		let changed: boolean;
		try {
			const result = await sessions.replaceGrants(row, grants);
			if (result === "ended") {
				return sendError(reply, 409, "session_ended", "这个会话已经结束，勾选不能再改");
			}
			changed = result === "replaced";
		} catch (error) {
			if (error instanceof GrantTargetsNotFoundError) return grantsNotFound(reply, error);
			if (error instanceof SessionNotFoundError) return sessionNotFound(reply);
			throw error;
		}
		// 换成和原来一样的勾选不算做了什么。
		if (changed) {
			await noteSession(request, row.id, (of) => ({ kind: "session_grants_replaced", ...of }));
		}
		return view((await sessions.find(row.id)) ?? row);
	});

	/**
	 * 单项增减（#495）：检查和整份替换同一段（发起人、勾上时的范围、项目内、已结束 409）；会话令牌在访问检查那一步就是 403
	 * （会话类的写只有人能做）。去掉不看范围、不要求那样东西还存在。
	 */
	const changeGrant = async (
		request: FastifyRequest,
		reply: FastifyReply,
		params: { id: string; kind: GrantChange["kind"]; item: string },
		add: boolean,
	) => {
		// 一项在请求体里（名字可以是 `.`、`..`，放进路径会被客户端整理掉），类别和格式已经过契约的校验（场景是 UUID）。
		const actor = actorOf(request);
		const row = await sessions.find(params.id);
		if (!row) return sessionNotFound(reply);
		if (row.createdByUserId === null || row.createdByUserId !== actor.userId) {
			return sendError(reply, 403, "forbidden", GRANTS_CREATOR_ONLY_MESSAGE);
		}
		if (add) {
			const lacking = grantScopeProblem(scopesOf(request), grantsWith(params.kind, params.item));
			if (lacking !== undefined) return sendError(reply, 403, "forbidden", lacking);
		}
		let changed: boolean;
		try {
			const result = await sessions.changeGrant(row, { kind: params.kind, item: params.item, add });
			if (result === "ended") {
				return sendError(reply, 409, "session_ended", "这个会话已经结束，勾选不能再改");
			}
			if (result === "limit") {
				return sendError(reply, 400, "grant_limit", grantLimitMessage(params.kind));
			}
			changed = result === "changed";
		} catch (error) {
			if (error instanceof GrantTargetsNotFoundError) return grantsNotFound(reply, error);
			if (error instanceof SessionNotFoundError) return sessionNotFound(reply);
			throw error;
		}
		// 已经勾上的再勾、本来没有的去掉（幂等成功、什么都没改）不算做了什么。
		if (changed) {
			await noteSession(request, row.id, async (of) => ({
				kind: "session_grant_changed",
				...of,
				added: add,
				grant: params.kind,
				item: params.item,
				item_name: await grantItemName(params.kind, params.item),
			}));
		}
		return view((await sessions.find(row.id)) ?? row);
	};
	contractRoute(app, sessionsApi.grantAdd, async ({ params, body }, reply, request) =>
		changeGrant(request, reply, { id: params.id, kind: body.kind, item: body.item }, true),
	);
	contractRoute(app, sessionsApi.grantRemove, async ({ params, body }, reply, request) =>
		changeGrant(request, reply, { id: params.id, kind: body.kind, item: body.item }, false),
	);

	contractRoute(app, sessionsApi.stop, async ({ params }, reply, request) => {
		const row = await sessions.find(params.id);
		if (!row) return sessionNotFound(reply);
		let stopped: boolean;
		try {
			const outcome = await service.stop(row);
			if (!outcome.ok) return refuse(reply, outcome);
			stopped = outcome.value;
		} catch (error) {
			if (error instanceof SessionNotFoundError) return sessionNotFound(reply);
			throw error;
		}
		// 空闲、已结束的会话没有什么可停的：不算做了什么。
		if (stopped) await noteSession(request, row.id, (of) => ({ kind: "session_stopped", ...of }));
		return view((await sessions.find(row.id)) ?? row);
	});
}
