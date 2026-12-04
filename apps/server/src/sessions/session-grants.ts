import {
	SESSION_GRANTS_MAX,
	type SessionGrants,
	type SessionGrantsInput,
	type SessionGrantsView,
} from "@sfly/schema";
import { and, asc, eq, inArray } from "drizzle-orm";
import { SCOPE_LABELS, type Scope } from "../auth/scopes.js";
import type { Db, Tx } from "../db/database.js";
import {
	agents,
	feishuBots,
	orchestrations,
	sessionAgents,
	sessionFeishuBots,
	sessionScenarios,
} from "../db/schema.js";
import type { ProjectId } from "../projects/project-id.js";

/**
 * 会话的勾选（#495）：这个会话可以改的场景、可以用的 Agent、可以发消息的飞书机器人（表在 `session_scenarios`、`session_agents`、
 * `session_feishu_bots`）。建会话时和建会话在同一个事务里写（`SessionStore.createWithTurn`），之后只有发起人能整份替换
 * （`SessionStore.replaceGrants`）。
 */

/** 去掉重复、三类都补齐（没写的一类是空的）：建会话的 `grants` 和改勾选的请求体都先过它。 */
export function normalizeGrants(input: SessionGrantsInput | undefined): SessionGrants {
	return {
		scenarios: [...new Set(input?.scenarios ?? [])],
		agents: [...new Set(input?.agents ?? [])],
		feishu_bots: [...new Set(input?.feishu_bots ?? [])],
	};
}

/**
 * 改勾选的人此刻有没有对应的范围（不能借会话放大自己的权限）：勾场景要「编辑」，勾 Agent、机器人要「运行」。
 * `scopes` 是访问检查得出的这次请求的范围（令牌的范围和用户此刻的范围的交集）。够时返回 undefined，不够时返回给人看的说明。
 */
export function grantScopeProblem(
	scopes: readonly Scope[],
	grants: SessionGrants,
): string | undefined {
	const lacking: string[] = [];
	const need = (scope: Scope, what: string) => {
		if (!scopes.includes(scope)) lacking.push(`勾选${what}要「${SCOPE_LABELS[scope]}」范围`);
	};
	if (grants.scenarios.length > 0) need("edit", "场景");
	if (grants.agents.length > 0) need("run", " Agent ");
	if (grants.feishu_bots.length > 0) need("run", "机器人");
	return lacking.length === 0 ? undefined : `${lacking.join("；")}：这次请求的凭据没有`;
}

/** 勾选的东西有不在会话的项目里（或不存在）的：按类列出找不到的（不区分「不存在」和「在别的项目里」）。 */
export class GrantTargetsNotFoundError extends Error {
	constructor(readonly missing: SessionGrants) {
		const parts = [
			missing.scenarios.length > 0 ? `场景 ${missing.scenarios.join("、")}` : undefined,
			missing.agents.length > 0 ? `Agent ${missing.agents.join("、")}` : undefined,
			missing.feishu_bots.length > 0 ? `机器人 ${missing.feishu_bots.join("、")}` : undefined,
		].filter((part) => part !== undefined);
		super(`勾选的这些在这个项目里找不到：${parts.join("；")}`);
	}
}

/**
 * 核对勾选的东西都在会话的项目里，并给它们加 `FOR KEY SHARE`（到事务结束都删不掉，写勾选时外键不会撞上并发的删除）；
 * 有找不到的抛 {@link GrantTargetsNotFoundError}。**要在锁会话那一行之前调用**：会话那一行是每条路径上最后拿的一把锁
 * （会话令牌保存场景时先锁场景、最后锁会话，这里反过来就可能互相等）。
 */
export async function lockGrantTargets(
	tx: Tx,
	project: ProjectId,
	grants: SessionGrants,
): Promise<void> {
	const found = {
		scenarios: new Set<string>(),
		agents: new Set<string>(),
		feishu_bots: new Set<string>(),
	};
	if (grants.scenarios.length > 0) {
		const rows = await tx
			.select({ id: orchestrations.id })
			.from(orchestrations)
			.where(
				and(eq(orchestrations.projectId, project), inArray(orchestrations.id, grants.scenarios)),
			)
			.for("key share");
		for (const row of rows) found.scenarios.add(row.id);
	}
	if (grants.agents.length > 0) {
		const rows = await tx
			.select({ name: agents.name })
			.from(agents)
			.where(and(eq(agents.projectId, project), inArray(agents.name, grants.agents)))
			.for("key share");
		for (const row of rows) found.agents.add(row.name);
	}
	if (grants.feishu_bots.length > 0) {
		const rows = await tx
			.select({ name: feishuBots.name })
			.from(feishuBots)
			.where(and(eq(feishuBots.projectId, project), inArray(feishuBots.name, grants.feishu_bots)))
			.for("key share");
		for (const row of rows) found.feishu_bots.add(row.name);
	}
	const missing: SessionGrants = {
		scenarios: grants.scenarios.filter((id) => !found.scenarios.has(id)),
		agents: grants.agents.filter((name) => !found.agents.has(name)),
		feishu_bots: grants.feishu_bots.filter((name) => !found.feishu_bots.has(name)),
	};
	if (missing.scenarios.length + missing.agents.length + missing.feishu_bots.length > 0) {
		throw new GrantTargetsNotFoundError(missing);
	}
}

/**
 * 把会话的勾选换成 `grants`（整份替换）。调用方已经核对过（{@link lockGrantTargets}），并持有会话那一行的锁或刚建出它。
 * 返回和原来比有没有变（「平台管理员的操作」只记真的改了的）。
 */
export async function writeGrants(
	tx: Tx,
	session: { id: string; projectId: ProjectId },
	grants: SessionGrants,
): Promise<boolean> {
	const scenarios = await tx
		.delete(sessionScenarios)
		.where(eq(sessionScenarios.sessionId, session.id))
		.returning({ item: sessionScenarios.orchestrationId });
	const agents = await tx
		.delete(sessionAgents)
		.where(eq(sessionAgents.sessionId, session.id))
		.returning({ item: sessionAgents.agentName });
	const bots = await tx
		.delete(sessionFeishuBots)
		.where(eq(sessionFeishuBots.sessionId, session.id))
		.returning({ item: sessionFeishuBots.botName });
	const same = (before: { item: string }[], after: readonly string[]) => {
		const wanted = new Set(after);
		return before.length === wanted.size && before.every((row) => wanted.has(row.item));
	};
	const changed = !(
		same(scenarios, grants.scenarios) &&
		same(agents, grants.agents) &&
		same(bots, grants.feishu_bots)
	);
	const base = { sessionId: session.id, projectId: session.projectId };
	if (grants.scenarios.length > 0) {
		await tx
			.insert(sessionScenarios)
			.values(grants.scenarios.map((orchestrationId) => ({ ...base, orchestrationId })));
	}
	if (grants.agents.length > 0) {
		await tx
			.insert(sessionAgents)
			.values(grants.agents.map((agentName) => ({ ...base, agentName })));
	}
	if (grants.feishu_bots.length > 0) {
		await tx
			.insert(sessionFeishuBots)
			.values(grants.feishu_bots.map((botName) => ({ ...base, botName })));
	}
	return changed;
}

/**
 * 会话触发的运行可以用的 Agent（#495，触发时读一次记在运行上）：会话此刻勾选的 Agent，按名字排；不是会话触发的（没有会话）
 * 是 null，表示不限制。
 */
export async function grantedAgents(
	db: Db | Tx,
	sessionId: string | null,
): Promise<string[] | null> {
	if (sessionId === null) return null;
	const rows = await db
		.select({ name: sessionAgents.agentName })
		.from(sessionAgents)
		.where(eq(sessionAgents.sessionId, sessionId))
		.orderBy(asc(sessionAgents.agentName));
	return rows.map((row) => row.name);
}

/** 派发到这台 Agent 行不行（#495）：运行不限制（不是会话触发的），或者 Agent 在触发时的勾选里。预检和派发用同一个判断。 */
export function agentAllowed(granted: readonly string[] | null, agent: string): boolean {
	return granted === null || granted.includes(agent);
}

/** 单项增减（#495）：勾上或去掉哪一类里的哪一项（场景 ID，或 Agent、机器人的名字）。 */
export interface GrantChange {
	kind: keyof SessionGrants;
	item: string;
	add: boolean;
}

/** 只有这一项的勾选（核对、检查范围时用，和整份替换走同一段代码）。 */
export function grantsWith(kind: keyof SessionGrants, item: string): SessionGrants {
	return { scenarios: [], agents: [], feishu_bots: [], [kind]: [item] };
}

/**
 * 勾上这一项会不会让这一类超过上限（{@link SESSION_GRANTS_MAX}，每个会话每一类）：这一项已经勾上了不算（幂等），
 * 没勾上而这一类已经满了才算。调用方持有会话那一行的锁（数的时候不会有别的写插进来）。
 */
export async function grantWouldExceedLimit(
	tx: Tx,
	sessionId: string,
	change: GrantChange,
): Promise<boolean> {
	const [table, column] =
		change.kind === "scenarios"
			? ([sessionScenarios, sessionScenarios.orchestrationId] as const)
			: change.kind === "agents"
				? ([sessionAgents, sessionAgents.agentName] as const)
				: ([sessionFeishuBots, sessionFeishuBots.botName] as const);
	const rows = await tx.select({ item: column }).from(table).where(eq(table.sessionId, sessionId));
	if (rows.some((row) => row.item === change.item)) return false;
	return rows.length >= SESSION_GRANTS_MAX;
}

/**
 * 勾上或去掉一项。调用方持有会话那一行的锁；勾上的那样东西已经核对过（{@link lockGrantTargets}）。已经是那样的什么都不做。
 * 返回有没有真的改了（勾上了原来没有的、去掉了原来有的）：「平台管理员的操作」只记真的改了的。
 */
export async function writeGrantChange(
	tx: Tx,
	session: { id: string; projectId: ProjectId },
	change: GrantChange,
): Promise<boolean> {
	const base = { sessionId: session.id, projectId: session.projectId };
	if (change.kind === "scenarios") {
		const rows = change.add
			? await tx
					.insert(sessionScenarios)
					.values({ ...base, orchestrationId: change.item })
					.onConflictDoNothing()
					.returning({ item: sessionScenarios.orchestrationId })
			: await tx
					.delete(sessionScenarios)
					.where(
						and(
							eq(sessionScenarios.sessionId, session.id),
							eq(sessionScenarios.orchestrationId, change.item),
						),
					)
					.returning({ item: sessionScenarios.orchestrationId });
		return rows.length > 0;
	}
	if (change.kind === "agents") {
		const rows = change.add
			? await tx
					.insert(sessionAgents)
					.values({ ...base, agentName: change.item })
					.onConflictDoNothing()
					.returning({ item: sessionAgents.agentName })
			: await tx
					.delete(sessionAgents)
					.where(
						and(eq(sessionAgents.sessionId, session.id), eq(sessionAgents.agentName, change.item)),
					)
					.returning({ item: sessionAgents.agentName });
		return rows.length > 0;
	}
	const rows = change.add
		? await tx
				.insert(sessionFeishuBots)
				.values({ ...base, botName: change.item })
				.onConflictDoNothing()
				.returning({ item: sessionFeishuBots.botName })
		: await tx
				.delete(sessionFeishuBots)
				.where(
					and(
						eq(sessionFeishuBots.sessionId, session.id),
						eq(sessionFeishuBots.botName, change.item),
					),
				)
				.returning({ item: sessionFeishuBots.botName });
	return rows.length > 0;
}

/** 会话的勾选（会话视图用）：场景带此刻的名字，按名字排；Agent、机器人按名字排。 */
export async function readGrants(db: Db | Tx, sessionId: string): Promise<SessionGrantsView> {
	const scenarios = await db
		.select({ id: orchestrations.id, name: orchestrations.name })
		.from(sessionScenarios)
		.innerJoin(orchestrations, eq(orchestrations.id, sessionScenarios.orchestrationId))
		.where(eq(sessionScenarios.sessionId, sessionId))
		.orderBy(asc(orchestrations.name), asc(orchestrations.id));
	const agentRows = await db
		.select({ name: sessionAgents.agentName })
		.from(sessionAgents)
		.where(eq(sessionAgents.sessionId, sessionId))
		.orderBy(asc(sessionAgents.agentName));
	const botRows = await db
		.select({ name: sessionFeishuBots.botName })
		.from(sessionFeishuBots)
		.where(eq(sessionFeishuBots.sessionId, sessionId))
		.orderBy(asc(sessionFeishuBots.botName));
	return {
		scenarios,
		agents: agentRows.map((row) => row.name),
		feishu_bots: botRows.map((row) => row.name),
	};
}
