import { agentsApi, devAgentsApi } from "@sfly/schema";
import type { FastifyInstance } from "fastify";
import type { AgentCredentialService } from "../agents/agent-credentials.js";
import type { AgentHub } from "../agents/agent-hub.js";
import { noteAdminDone } from "../auth/access-result.js";
import type { AccountService } from "../auth/accounts.js";
import type { Engine } from "../engine/engine.js";
import type { OrchestrationStore } from "../orchestrations/orchestration-store.js";
import { agentReferences } from "../orchestrations/usage.js";
import { parseProjectId, pathProject } from "../projects/project-id.js";
import { contractRoute } from "./contract-route.js";
import { sendError } from "./errors.js";

/**
 * Agent API（契约见 @sfly/schema 的 agentsApi）：`/projects/:project/agents` 项目里全部注册过的 Agent，立即更新、凭据、停用和恢复、注销；
 * 项目从路径里取（#488）。
 */
export function registerAgentRoutes(
	app: FastifyInstance,
	{
		hub,
		engine,
		orchestrations,
		credentials,
		accounts,
	}: {
		hub: AgentHub;
		engine: Engine;
		orchestrations: OrchestrationStore;
		credentials: AgentCredentialService;
		accounts: AccountService;
	},
): void {
	contractRoute(app, agentsApi.get, async ({ params }, reply) => {
		const project = pathProject(params);
		const agent = await hub.find(project, params.name);
		if (agent === undefined) return sendError(reply, 404, "not_found", "没有这台 Agent");
		const references = agentReferences(await orchestrations.rawHeadDocuments(project));
		return { ...agent, referencing_orchestrations: references.get(agent.name) ?? 0 };
	});
	contractRoute(app, agentsApi.updateNow, async ({ params }, reply, raw) => {
		const outcome = await engine.updateNow(pathProject(params), params.name);
		if (!outcome.ok) return sendError(reply, outcome.status, outcome.code, outcome.message);
		await noteAdminDone(raw.access, () => ({
			kind: "agent_updated_now",
			agent: params.name,
			terminated: outcome.terminated.length,
		}));
		return { terminated_tasks: outcome.terminated };
	});
	// ---- Agent 凭据：项目管理员（「管理」范围）签发、吊销；原值只在签发的响应里出现一次 ----
	contractRoute(app, agentsApi.listCredentials, async ({ params }) => ({
		credentials: await credentials.list(pathProject(params), params.name),
	}));
	contractRoute(app, agentsApi.issueCredential, async ({ params }, reply, raw) => {
		const issued = await credentials.issue(pathProject(params), params.name);
		await noteAdminDone(raw.access, () => ({
			kind: "agent_credential_issued",
			agent: params.name,
			prefix: issued.credential.prefix,
		}));
		return reply.code(201).send(issued);
	});
	contractRoute(app, agentsApi.importCredential, async ({ params, body }, reply, raw) => {
		const result = await credentials.importHash(pathProject(params), params.name, {
			prefix: body.prefix,
			tokenHash: body.token_hash,
		});
		if (!result.ok) {
			return sendError(reply, 409, "credential_conflict", result.message);
		}
		// 幂等命中（什么都没改）不记「做了什么」。
		await noteAdminDone(raw.access, () =>
			result.created
				? {
						kind: "agent_credential_imported",
						agent: params.name,
						prefix: result.credential.prefix,
					}
				: undefined,
		);
		return reply
			.code(result.created ? 201 : 200)
			.send({ credential: result.credential, created: result.created });
	});
	contractRoute(app, agentsApi.revokeCredential, async ({ params }, reply, raw) => {
		const result = await credentials.revoke(pathProject(params), params.name, params.id);
		if (result === "not_found") {
			return sendError(reply, 404, "not_found", "这台 Agent 没有这个凭据");
		}
		// 凭据的前缀只为平台管理员的写多读一次（吊销了哪一个）。已经吊销过的（什么都没改）不算做了什么。
		await noteAdminDone(raw.access, async () => {
			if (result !== "revoked") return undefined;
			const listed = await credentials.list(pathProject(params), params.name);
			const revoked = listed.find((credential) => credential.id === params.id);
			return {
				kind: "agent_credential_revoked",
				agent: params.name,
				prefix: revoked?.prefix ?? "",
			};
		});
		return reply.code(204).send();
	});
	// ---- 停用、恢复 ----
	contractRoute(app, agentsApi.disable, async ({ params }, reply, raw) => {
		const result = await hub.setDisabled(pathProject(params), params.name, true);
		if (result === "not_found") return sendError(reply, 404, "not_found", "没有这台 Agent");
		// 已经是这个状态的（什么都没改）不算做了什么。
		await noteAdminDone(raw.access, () =>
			result === "ok" ? { kind: "agent_disabled", agent: params.name } : undefined,
		);
		return reply.code(204).send();
	});
	contractRoute(app, agentsApi.enable, async ({ params }, reply, raw) => {
		const result = await hub.setDisabled(pathProject(params), params.name, false);
		if (result === "not_found") return sendError(reply, 404, "not_found", "没有这台 Agent");
		// 已经是这个状态的（什么都没改）不算做了什么。
		await noteAdminDone(raw.access, () =>
			result === "ok" ? { kind: "agent_enabled", agent: params.name } : undefined,
		);
		return reply.code(204).send();
	});
	// ---- 注销：断开连接、吊销凭据、释放名字；不可恢复，历史记录保留 ----
	contractRoute(app, agentsApi.deregister, async ({ params }, reply, raw) => {
		const result = await hub.deregister(pathProject(params), params.name);
		if (result === "not_found") return sendError(reply, 404, "not_found", "没有这台 Agent");
		await noteAdminDone(raw.access, () => ({ kind: "agent_deregistered", agent: params.name }));
		return reply.code(204).send();
	});
	// ---- 我的开发 Agent：名字由控制面生成，只认有用户的人的凭据（访问检查保证），要「编辑」范围 ----
	contractRoute(app, devAgentsApi.create, async ({ params, body }, reply, raw) => {
		const userId = raw.access?.userId;
		const project = parseProjectId(params.project);
		const user = userId == null ? undefined : await accounts.findUser(userId);
		if (user === undefined || project === undefined) {
			return sendError(reply, 401, "unauthorized", "凭据无效、已过期或已吊销");
		}
		const result = await credentials.issueDev(project, user, body.host);
		if (result.ok) {
			await noteAdminDone(raw.access, () => ({ kind: "dev_agent_registered", agent: result.name }));
			return reply
				.code(201)
				.send({ name: result.name, credential: result.credential, token: result.token });
		}
		if (result.reason === "exists") {
			return sendError(
				reply,
				409,
				"dev_agent_exists",
				`已经有一台叫 ${result.name} 的 Agent：换一个主机名`,
			);
		}
		if (result.reason === "invalid_host") {
			return sendError(reply, 400, "invalid_host", "主机名只能写小写字母、数字和连字符");
		}
		return sendError(
			reply,
			400,
			"dev_agent_name_too_long",
			`名字 ${result.name} 太长：换一个短一点的主机名`,
		);
	});
	contractRoute(app, devAgentsApi.revoke, async ({ params }, reply, raw) => {
		const userId = raw.access?.userId;
		const project = parseProjectId(params.project);
		if (userId == null || project === undefined) {
			return sendError(reply, 401, "unauthorized", "凭据无效、已过期或已吊销");
		}
		const result = await credentials.revokeDev(project, params.name, {
			userId,
			canManage: raw.access?.scopes.includes("manage") ?? false,
		});
		if (result.kind === "not_found") {
			return sendError(reply, 404, "not_found", "没有这台开发 Agent");
		}
		if (result.kind === "forbidden") {
			return sendError(reply, 403, "forbidden", "只能吊销自己的开发 Agent，或者需要「管理」范围");
		}
		await noteAdminDone(raw.access, () =>
			result.kind === "revoked" ? { kind: "dev_agent_revoked", agent: params.name } : undefined,
		);
		return reply.code(204).send();
	});
	contractRoute(app, agentsApi.list, async ({ params }) => {
		const project = pathProject(params);
		const [agents, documents] = await Promise.all([
			hub.list(project),
			orchestrations.rawHeadDocuments(project),
		]);
		// 引用数随各场景的最新版本变化，查询时现算。
		const references = agentReferences(documents);
		return {
			agents: agents.map((agent) => ({
				...agent,
				referencing_orchestrations: references.get(agent.name) ?? 0,
			})),
			control_plane_version: hub.version,
			min_agent_version: hub.minAgentVersion,
			rejected_agents: hub.belowMinimum(project),
		};
	});
}
