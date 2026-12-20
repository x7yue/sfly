// Agent 连接时的身份：Hello.token 必须是按台签发的 Agent 凭据（ADR 0029「迁移与过渡」、规格 #492；#848 起不再接受共享令牌
// 和不带凭据的连接）。
//
// - **Agent 凭据**（`sfly_agt_` 前缀，按台签发）：项目和名字从凭据得出，`Hello.name` 和它不一致就拒绝；吊销的拒绝。
//   开发 Agent 的凭据（记在一个用户名下）还要所属用户没有被停用：停用期间拒绝连接、已连着的断开（`control-plane.ts` 订阅用户
//   停用的广播），启用之后同一个凭据照常——停用是可撤回的暂停，不吊销凭据；停用的用户自己吊销不了（访问检查 401），项目管理员可以。
// - **没有凭据、共享令牌（`SFLY_AGENT_TOKEN`）、不认识的令牌一律拒绝**，说明里写明怎么签发和换成 Agent 凭据。
// - **Agent 按项目 + 名字认**（#502）：只看连接的项目里有没有这个名字，别的项目里同名的 Agent 是另一台，不影响这次连接。
// 停用的 Agent 不论带不带凭据都不能连接。
import { and, eq } from "drizzle-orm";
import { hashCredential } from "../auth/credential-hash.js";
import type { Clock } from "../clock.js";
import type { AuthBorrowGate, DbTimers } from "../db/auth-gate.js";
import { AuthCheck, authTransaction, DEFAULT_AUTH_WAITS } from "../db/auth-transaction.js";
import type { Db, Tx } from "../db/database.js";
import { agentCredentials, agents, users } from "../db/schema.js";
import type { ProjectId } from "../projects/project-id.js";

/** 一条连接是怎么认的身份（记在连接上，也写进 `agents.last_auth_kind`）：#848 起只有按台签发的 Agent 凭据。 */
export type AgentAuth = { kind: "agent"; credentialId: string };

export interface Refusal {
	code: "unauthenticated" | "permission_denied";
	message: string;
}

export type AuthOutcome =
	| { ok: true; auth: AgentAuth; project: ProjectId }
	| ({ ok: false } & Refusal);

const refuse = (code: Refusal["code"], message: string): AuthOutcome & { ok: false } => ({
	ok: false,
	code,
	message,
});

const REVOKED = "invalid agent token: Agent 凭据已被吊销";
const OWNER_DISABLED =
	"invalid agent token: 这个开发 Agent 所属的用户已被停用，恢复用户之后才能连接";
const agentDisabled = (name: string) => `Agent「${name}」已被停用：让项目管理员恢复它`;

/** 被拒绝时告诉对方怎么签发和换成 Agent 凭据（#848）。 */
const SWITCH_TO_CREDENTIAL =
	"让项目管理员在控制台的 Agent 页面或运行 `sfly agent credentials issue <名字>` 为这台 Agent 签发 Agent 凭据，写进 agent.env 的 SFLY_TOKEN 后重启 Agent";

export const noCredentialMessage = (): string =>
	`invalid agent token: 这个版本起 Agent 必须带按台签发的 Agent 凭据，不再接受不带凭据的连接；${SWITCH_TO_CREDENTIAL}`;

const sharedTokenMessage = (): string =>
	`invalid agent token: 共享令牌（SFLY_AGENT_TOKEN）不再接受，这个版本起 Agent 只能用按台签发的 Agent 凭据连接；${SWITCH_TO_CREDENTIAL}`;

export const unknownTokenMessage = (): string =>
	`invalid agent token: 不是有效的 Agent 凭据；${SWITCH_TO_CREDENTIAL}`;

export interface AuthenticateOptions {
	gate?: AuthBorrowGate;
	deadline?: number;
	signal?: AbortSignal;
	waits?: { borrowMs: number; statementMs: number };
	now?: () => number;
	timers?: DbTimers;
}

export class AgentAuthenticator {
	constructor(
		private readonly deps: {
			db: Db;
			clock: Clock;
		},
	) {}

	/** 认 Hello 里的凭据；通过时记下凭据的最后使用时间。 */
	async authenticate(
		token: string | undefined,
		name: string,
		options?: AuthenticateOptions,
	): Promise<AuthOutcome> {
		if (options?.gate === undefined || options.deadline === undefined) {
			return this.#authenticate(this.deps.db, new AuthCheck(), token, name);
		}
		const { gate, deadline, signal, waits, now, timers } = options;
		return authTransaction(
			this.deps.db,
			{
				deadline,
				gate,
				borrowMs: waits?.borrowMs ?? DEFAULT_AUTH_WAITS.borrowMs,
				statementMs: waits?.statementMs ?? DEFAULT_AUTH_WAITS.statementMs,
				...(signal === undefined ? {} : { signal }),
				...(now === undefined ? {} : { now }),
				...(timers === undefined ? {} : { timers }),
			},
			(tx, check) => this.#authenticate(tx, check, token, name),
		);
	}

	async #authenticate(
		db: Db | Tx,
		check: AuthCheck,
		token: string | undefined,
		name: string,
	): Promise<AuthOutcome> {
		const presented = token ?? "";
		if (presented === "") return refuse("unauthenticated", noCredentialMessage());

		await check.step();
		const [credential] = await db
			.select()
			.from(agentCredentials)
			.where(eq(agentCredentials.tokenHash, hashCredential(presented)));
		if (credential === undefined) return refuse("unauthenticated", unknownTokenMessage());
		if (credential.revokedAt !== null) return refuse("unauthenticated", REVOKED);
		if (credential.kind !== "agent") {
			// 启动时会删掉旧的共享令牌记录（`removeSharedAgentTokens`）；这里防的是清理之前或手工留下的记录。
			return refuse("unauthenticated", sharedTokenMessage());
		}
		if (credential.userId !== null && (await this.#ownerDisabled(credential.userId, db, check))) {
			return refuse("unauthenticated", OWNER_DISABLED);
		}
		if (credential.agentName !== name) {
			return refuse(
				"permission_denied",
				`这个 Agent 凭据属于「${credential.agentName}」，Hello 报的名字是「${name}」：一个凭据只能用来连它自己的那一台`,
			);
		}
		const auth: AgentAuth = { kind: "agent", credentialId: credential.id };
		const project = credential.projectId;
		const refusal = await this.#standing(auth, name, project, db, check);
		if (refusal !== undefined) return { ok: false, ...refusal };
		await check.step();
		await db
			.update(agentCredentials)
			.set({ lastUsedAt: this.deps.clock.now() })
			.where(eq(agentCredentials.id, credential.id));
		return { ok: true, auth, project };
	}

	/**
	 * 连接登记进连接表之前、在引擎的锁里再看一遍（{@link AgentHub.attach} 的 `verify`）：认身份之后、登记之前，凭据可能被吊销、
	 * 所属用户可能被停用、这台 Agent 可能被停用；吊销和停用时断开已登记的连接也在同一把锁里（`closeByCredentials`、`setDisabled`），
	 * 所以不论谁先，不会有一条已经被取消资格的连接留在连接表里。返回 undefined 表示没有问题。
	 */
	async recheck(
		auth: AgentAuth,
		name: string,
		project: ProjectId,
		/** 登记的事务：再确认的读都在它里面。 */
		db: Db | Tx = this.deps.db,
	): Promise<Refusal | undefined> {
		const [credential] = await db
			.select({ revokedAt: agentCredentials.revokedAt, userId: agentCredentials.userId })
			.from(agentCredentials)
			.where(eq(agentCredentials.id, auth.credentialId));
		if (credential === undefined || credential.revokedAt !== null) {
			return { code: "unauthenticated", message: REVOKED };
		}
		if (
			credential.userId !== null &&
			(await this.#ownerDisabled(credential.userId, db, new AuthCheck()))
		) {
			return { code: "unauthenticated", message: OWNER_DISABLED };
		}
		return this.#standing(auth, name, project, db, new AuthCheck());
	}

	/**
	 * 这个项目里这个名字对这次连接的资格（认身份和登记前再确认共用；别的项目里的同名 Agent 是另一台，不看，#502）：
	 * 登记在这个项目里、被停用：已被停用。通过返回 undefined。
	 */
	async #standing(
		_auth: AgentAuth,
		name: string,
		project: ProjectId,
		db: Db | Tx,
		check: AuthCheck,
	): Promise<Refusal | undefined> {
		await check.step();
		const [existing] = await db
			.select({ disabledAt: agents.disabledAt })
			.from(agents)
			.where(and(eq(agents.projectId, project), eq(agents.name, name)));
		if (existing?.disabledAt) return { code: "permission_denied", message: agentDisabled(name) };
		return undefined;
	}

	async #ownerDisabled(userId: string, db: Db | Tx, check: AuthCheck): Promise<boolean> {
		await check.step();
		const [owner] = await db
			.select({ disabledAt: users.disabledAt })
			.from(users)
			.where(eq(users.id, userId));
		return owner?.disabledAt !== null;
	}
}
