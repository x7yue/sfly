// 契约路由的访问检查的共享夹具（#1026：access-guard.test.ts 按主题拆开时提出来的）。
//
// 每个测试文件在 beforeEach 里调 `resetAccessGuard`，之后直接按名字用 `store`、`guard`、`run(...)`：
// 它们是对同一套内存里的 AccessStore 和时钟的引用，每个用例重新建一套。
import { httpContract, type RouteDef } from "@sfly/schema";
import { AccessGuard, type AccessRequest, type AccessResult } from "../../src/auth/access-guard.js";
import { LOGIN_ONLY_ROUTES, locatorOf, routeKey } from "../../src/auth/access-rules.js";
import type { StoredToken, StoredUser } from "../../src/auth/access-store.js";
import { hashCredential } from "../../src/auth/credential-hash.js";
import { SCOPES } from "../../src/auth/scopes.js";
import type { ProjectId } from "../../src/projects/project-id.js";
import { FakeAccessStore } from "./fake-access-store.js";
import { ManualClock } from "./manual-clock.js";

const NOW = "2026-06-01T00:00:00.000Z";
export const BEFORE = new Date("2026-05-01T00:00:00Z");
const AFTER = new Date("2026-07-01T00:00:00Z");
export const p = (id: string) => id as ProjectId;
export const DEFAULT = p("default");
export const ALPHA = p("alpha");

export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** 默认项目（乙，被访问的）和项目 alpha（甲，攻击者的）各有一套场景、运行、任务。 */
export const RES = {
	scenario: { default: id(1), alpha: id(2) },
	run: { default: id(11), alpha: id(12) },
	task: { default: id(21), alpha: id(22), mine: id(23) },
};

export const user = (n: number, extra: Partial<StoredUser> = {}): StoredUser => ({
	id: id(100 + n),
	displayName: `用户${n}`,
	disabledAt: null,
	isPlatformAdmin: false,
	...extra,
});
export const USERS = {
	reader: user(1),
	editor: user(2),
	boss: user(3),
	admin: user(4, { isPlatformAdmin: true }),
	outsider: user(5),
	stranger: user(6),
	/** 平台管理员，同时是默认项目的成员：只读 / 编辑者 / 项目管理员。 */
	adminMember: user(7, { isPlatformAdmin: true }),
	adminEditor: user(8, { isPlatformAdmin: true }),
	adminBoss: user(9, { isPlatformAdmin: true }),
};

export let store: FakeAccessStore;
export let guard: AccessGuard;
export let clock: ManualClock;
let counter = 0;

/** 每个用例重新建一套存储、时钟和访问检查（原来主 describe 里的 beforeEach）。 */
export function resetAccessGuard(): void {
	clock = new ManualClock(NOW);
	store = new FakeAccessStore();
	guard = new AccessGuard({ store, clock });
	store.projects.add("alpha");
	store.scenarios.set(RES.scenario.default, DEFAULT).set(RES.scenario.alpha, ALPHA);
	store.runs.set(RES.run.default, DEFAULT).set(RES.run.alpha, ALPHA);
	store.tasks
		.set(RES.task.default, { projectId: DEFAULT, agentName: "agent-default" })
		.set(RES.task.alpha, { projectId: ALPHA, agentName: "agent-alpha" })
		.set(RES.task.mine, { projectId: DEFAULT, agentName: "agent-a" });
	store.setRole("default", USERS.reader, "read_only");
	store.setRole("default", USERS.editor, "editor");
	store.setRole("default", USERS.boss, "project_admin");
	store.setRole("alpha", USERS.outsider, "project_admin");
	store.setRole("default", USERS.adminMember, "read_only");
	store.setRole("default", USERS.adminEditor, "editor");
	store.setRole("default", USERS.adminBoss, "project_admin");
}

/** 用例里要一个不会和别的凭据撞上的名字或密钥时用（拆开前的 `++counter`）。 */
export const unique = (prefix: string) => `${prefix}-${++counter}`;

/** 登记一个登录，返回请求头里的 Cookie。 */
export const login = (
	who: StoredUser,
	extra: { idleExpiresAt?: Date; revokedAt?: Date | null } = {},
) => {
	const cookie = `cookie-${++counter}`;
	store.logins.set(hashCredential(cookie), {
		id: `login-${counter}`,
		lastUsedAt: clock.now(),
		user: who,
		idleExpiresAt: extra.idleExpiresAt ?? AFTER,
		revokedAt: extra.revokedAt ?? null,
	});
	return { cookie: `sfly_login=${cookie}` };
};
export const token = (fields: Partial<StoredToken> & Pick<StoredToken, "kind">) => {
	const secret = `sfly_x_${++counter}`;
	store.tokens.set(hashCredential(secret), {
		id: `token-${counter}`,
		name: `令牌${counter}`,
		user: null,
		projectId: null,
		scopes: [...SCOPES],
		// 任务凭据默认是「这次任务尝试还在 Agent 手上」。
		taskActive: fields.kind === "task" ? true : null,
		expiresAt: null,
		revokedAt: null,
		lastUsedAt: null,
		...fields,
	});
	return { authorization: `Bearer ${secret}` };
};
export const personal = (who: StoredUser, extra: Partial<StoredToken> = {}) =>
	token({ kind: "personal", user: who, ...extra });

export type Credentials = Pick<AccessRequest, "authorization" | "cookie">;

/** 一个接口的请求：路径参数里的 ID 指向 `project` 里的资源，其余参数填样本值。 */
export const request = (
	route: RouteDef,
	credentials: Credentials,
	project: "default" | "alpha" = "default",
	params: Record<string, string> = {},
): AccessRequest => {
	const filled: Record<string, string> = {};
	for (const name of route.path.matchAll(/:([A-Za-z_]+)|\*$/g)) {
		filled[name[1] ?? "*"] = "x";
	}
	// 路径里的项目（`/projects/:project/…`）：指向这次请求作用的项目。
	if ("project" in filled) filled.project = project;
	const target = route.resource.target;
	if (typeof target === "object" && "params" in target) {
		const kind = route.resource.kind;
		if (kind === "scenario") filled[target.params] = RES.scenario[project];
		if (kind === "run") filled[target.params] = RES.run[project];
		if (kind === "task") filled[target.params] = RES.task[project];
	}
	// 登录 Cookie 要同源的请求才认（./cross-site.ts）：这些测试默认是控制台自己发的请求。
	return {
		route,
		params: { ...filled, ...params },
		fetchSite: "same-origin",
		...credentials,
	};
};
export const run = (route: RouteDef, credentials: Credentials, project?: "default" | "alpha") =>
	guard.check(request(route, credentials, project));

export const outcome = (result: AccessResult) => (result.ok ? "ok" : result.status);
export const OUTSIDE_PROJECT = httpContract.filter((def) => {
	const from = locatorOf(def)?.from;
	return from !== "none" && from !== "account";
});
export const SYSTEM = httpContract.filter((def) => locatorOf(def)?.from === "none");
/** 只认人的登录的接口：令牌（含带管理范围的个人令牌）是 403。 */
export const loginOnly = (def: RouteDef) => routeKey(def) in LOGIN_ONLY_ROUTES;
export const route = (key: string): RouteDef => {
	const found = httpContract.find((def) => routeKey(def) === key);
	if (!found) throw new Error(`契约里没有 ${key}`);
	return found;
};
