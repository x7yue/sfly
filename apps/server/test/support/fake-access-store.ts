import type {
	AccessStore,
	AdminWrite,
	StoredAgentCredential,
	StoredLogin,
	StoredToken,
	StoredUser,
} from "../../src/auth/access-store.js";
import type { ProjectRole } from "../../src/db/schema.js";
import type { ProjectId } from "../../src/projects/project-id.js";

/** 内存里的 {@link AccessStore}：访问检查不连数据库的测试用（鉴权模块不依赖 Fastify，也不依赖数据库）。 */
export class FakeAccessStore implements AccessStore {
	readonly tokens = new Map<string, StoredToken>();
	readonly logins = new Map<string, StoredLogin>();
	readonly agentCredentials = new Map<string, StoredAgentCredential>();
	readonly roles = new Map<string, ProjectRole>();
	/** 按 ID 读得到的用户（批准执行的票据用）。 */
	readonly users = new Map<string, StoredUser>();
	readonly projects = new Set<string>(["default", "public"]);
	readonly scenarios = new Map<string, ProjectId>();
	/** 场景是哪个会话建的（没有会话为 null）；没登记的场景视为不是会话建的。 */
	readonly scenarioSessions = new Map<string, string | null>();
	/** 会话的场景勾选：`会话 ID|场景 ID`。 */
	readonly scenarioGrants = new Set<string>();
	readonly runs = new Map<string, ProjectId>();
	/** 运行是哪个会话触发的（没有会话为 null）；没登记的运行视为人触发的。 */
	readonly runSessions = new Map<string, string | null>();
	readonly sessions = new Map<string, ProjectId>();
	readonly tasks = new Map<string, { projectId: ProjectId; agentName: string | null }>();
	readonly adminWrites: AdminWrite[] = [];
	/** 登录用了之后写下的最后使用时间和空闲期限。 */
	readonly touches: { id: string; lastUsedAt: Date; idleExpiresAt: Date }[] = [];
	/** 令牌用了之后写下的最后使用时间（`touchToken` 真的写了的）。 */
	readonly tokenTouches: { id: string; at: Date }[] = [];
	/** 回填的响应状态码（`completeAdminWrite`）。 */
	readonly adminResults: { id: string; status: number }[] = [];
	/** 每个方法被调用的次数：不需要凭据的请求不该读库。 */
	reads = 0;

	setRole(project: string, user: StoredUser, role: ProjectRole | undefined): void {
		const key = `${project}|${user.id}`;
		if (role === undefined) this.roles.delete(key);
		else this.roles.set(key, role);
	}

	async liveMemberships(pairs: readonly { project: ProjectId; userId: string }[]) {
		this.reads++;
		return new Set(
			pairs
				.filter((pair) => this.roles.has(`${pair.project}|${pair.userId}`))
				.map((pair) => `${pair.project}\n${pair.userId}`),
		);
	}
	async tokenByHash(hash: string) {
		this.reads++;
		return this.tokens.get(hash);
	}
	async liveCredentials(
		ids: { loginIds: readonly string[]; tokenIds: readonly string[] },
		now: Date,
	) {
		const loginIds = new Set<string>();
		for (const login of this.logins.values()) {
			if (
				ids.loginIds.includes(login.id) &&
				login.revokedAt === null &&
				login.idleExpiresAt > now &&
				login.user.disabledAt === null
			) {
				loginIds.add(login.id);
			}
		}
		const tokenIds = new Set<string>();
		for (const token of this.tokens.values()) {
			if (
				ids.tokenIds.includes(token.id) &&
				token.revokedAt === null &&
				(token.expiresAt === null || token.expiresAt > now) &&
				(token.user === null || token.user.disabledAt === null)
			) {
				tokenIds.add(token.id);
			}
		}
		return { loginIds, tokenIds };
	}
	async touchToken(id: string, at: Date, intervalMs: number) {
		for (const token of this.tokens.values()) {
			if (token.id !== id) continue;
			// 和数据库实现一样：上一次记录离现在不到一个间隔就不写。
			if (token.lastUsedAt !== null && token.lastUsedAt.getTime() > at.getTime() - intervalMs) {
				return false;
			}
			token.lastUsedAt = at;
			this.tokenTouches.push({ id, at });
			return true;
		}
		return false;
	}
	async loginByCookieHash(hash: string) {
		this.reads++;
		return this.logins.get(hash);
	}
	async touchLogin(id: string, lastUsedAt: Date, idleExpiresAt: Date) {
		this.touches.push({ id, lastUsedAt, idleExpiresAt });
		for (const login of this.logins.values()) {
			if (login.id === id) Object.assign(login, { lastUsedAt, idleExpiresAt });
		}
	}
	async agentCredentialByHash(hash: string) {
		this.reads++;
		return this.agentCredentials.get(hash);
	}
	async user(id: string) {
		return this.users.get(id);
	}

	async role(project: ProjectId, userId: string) {
		this.reads++;
		return this.roles.get(`${project}|${userId}`);
	}
	async projectExists(project: ProjectId) {
		this.reads++;
		return this.projects.has(project);
	}
	async scenarioOwner(id: string, grantedTo: string | null) {
		this.reads++;
		const projectId = this.scenarios.get(id);
		return projectId === undefined
			? undefined
			: {
					projectId,
					sessionId: this.scenarioSessions.get(id) ?? null,
					granted: grantedTo !== null && this.scenarioGrants.has(`${grantedTo}|${id}`),
				};
	}
	async projectOfRun(id: string) {
		this.reads++;
		return this.runs.get(id);
	}
	async runOwner(id: string) {
		this.reads++;
		const projectId = this.runs.get(id);
		return projectId === undefined
			? undefined
			: { projectId, sessionId: this.runSessions.get(id) ?? null };
	}
	async sessionOfRun(id: string) {
		this.reads++;
		if (!this.runs.has(id)) return undefined;
		return this.runSessions.get(id) ?? null;
	}
	async projectOfTask(id: string) {
		this.reads++;
		return this.tasks.get(id)?.projectId;
	}
	async projectOfSession(id: string) {
		this.reads++;
		return this.sessions.get(id);
	}
	async taskAssignment(id: string) {
		this.reads++;
		return this.tasks.get(id);
	}
	async recordAdminWrite(write: AdminWrite) {
		this.adminWrites.push(write);
		return `admin-write-${this.adminWrites.length}`;
	}
	async completeAdminWrite(id: string, status: number) {
		this.adminResults.push({ id, status });
	}
}
