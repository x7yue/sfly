// #930「复制场景到别的项目」：复制写到请求体里的目标项目（不写时是源场景所在的项目）。
// 权限：调用方在源项目有「读」（访问检查按定位到的场景检查），在目标项目有「编辑」（处理函数读到请求体之后检查）。
// 目标项目里的 Agent、节点包、飞书机器人、项目密钥按目标项目检查：保存时的警告、预检的阻断走现有的同一处检查（ADR 0029），
// 项目密钥只复制名字引用，目标项目里没有时在预检和触发时才知道。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCESS_NOT_FOUND_MESSAGE } from "../src/auth/access-guard.js";
import { bearer, TestAccounts } from "./support/credentials.js";
import { nodePackageArchive } from "./support/package-archive.js";
import { registerAgents } from "./support/registered-agents.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

type Headers = Record<string, string>;

/** 默认 Agent 与一个包节点：复制到目标项目后，这三样（Agent、节点包、运行通知的机器人）都可能不在。 */
const DOCUMENT = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [{ name: "host", type: "string", required: true }] },
		{ id: "one", kind: "package", package: "thing", node: "echo" },
	],
	edges: [{ from: "entry", to: "one", kind: "chain" }],
	packages: { thing: "1.0.0" },
};

/** 一个项目的标识对：源项目、目标项目。 */
interface Pair {
	from: string;
	to: string;
}

describe("复制场景到别的项目", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;

	/** 发请求、读 JSON：凭据都由调用方写明。 */
	const call = async (method: string, path: string, headers: Headers, body?: unknown) => {
		const res = await cp.fetch(path, {
			method,
			credentials: "omit",
			headers: {
				...headers,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		const text = await res.text();
		return {
			status: res.status,
			body: (text === "" ? undefined : JSON.parse(text)) as Record<string, unknown>,
		};
	};

	type Login = "owner" | "reader" | "editor" | "outsider" | "stranger" | "platform";
	const users = {} as Record<Login, { id: string; headers: Headers }>;
	/** 源项目的项目令牌、限定了源项目的个人令牌：每个用例按自己的源项目现签。 */
	const projectTokenOf = async (project: string) => bearer(await accounts.projectToken(project));
	const limitedTokenOf = async (project: string) =>
		bearer(await accounts.personalToken(users.owner.id, { project }));

	/** 建一对项目：`from` 是源，`to` 是目标。 */
	const pair = async (prefix: string): Promise<Pair> => {
		const from = `${prefix}-src`;
		const to = `${prefix}-dst`;
		await accounts.project(from);
		await accounts.project(to);
		return { from, to };
	};

	/** 把源场景要引用的三样东西都登记在这个项目里：Agent、节点包、飞书机器人。 */
	const populate = async (project: string, admin: Headers) => {
		await registerAgents(cp.database.url, ["agent-a"], project);
		const archive = nodePackageArchive("thing", "1.0.0", { echo: [] });
		const published = await cp.fetch(`/projects/${project}/packages`, {
			method: "POST",
			credentials: "omit",
			headers: {
				...admin,
				"content-type": "application/octet-stream",
			},
			body: archive as Uint8Array<ArrayBuffer>,
		});
		expect(published.status, await published.clone().text()).toBe(201);
		const bot = await call("POST", `/projects/${project}/feishu-bots`, admin, {
			name: "hook",
			webhook_url: "https://example.com/hook",
		});
		expect(bot.status, JSON.stringify(bot.body)).toBe(201);
	};

	/** 在源项目里建一个有第 1 版的场景，返回它的 ID。 */
	const source = async (project: string, admin: Headers, name: string) => {
		const created = await call("POST", `/projects/${project}/orchestrations`, admin, {
			name,
			description: "说明",
		});
		expect(created.status, JSON.stringify(created.body)).toBe(201);
		const id = created.body.id as string;
		const saved = await call("POST", `/orchestrations/${id}/versions`, admin, {
			base_version: 0,
			document: DOCUMENT,
		});
		expect(saved.status, JSON.stringify(saved.body)).toBe(201);
		return id;
	};

	/** 这个项目里场景的名称（含已归档的）。 */
	const namesIn = async (project: string, admin: Headers): Promise<string[]> => {
		const listed = await call("GET", `/projects/${project}/orchestrations?archived=true`, admin);
		expect(listed.status).toBe(200);
		return (listed.body.orchestrations as Array<{ name: string }>).map((o) => o.name);
	};

	/** 错误响应。 */
	const expectError = (res: { status: number; body: Record<string, unknown> }, code: string) => {
		const error = res.body.error as { code: string; message: string; details?: unknown };
		expect(error.code, JSON.stringify(res.body)).toBe(code);
		return error;
	};

	beforeAll(async () => {
		cp = await startTestControlPlane();
		accounts = new TestAccounts(cp.database.url);
		const add = async (login: Login, options: { admin?: boolean } = {}) => {
			const id = await accounts.user(login, options);
			users[login] = { id, headers: bearer(await accounts.personalToken(id)) };
			return users[login];
		};
		await add("owner");
		await add("reader");
		await add("editor");
		await add("outsider");
		await add("stranger");
		await add("platform", { admin: true });
	}, 60_000);
	afterAll(async () => {
		await accounts?.close();
		await cp?.close();
	});

	it("复制到目标项目：新场景在目标项目里，第 1 版、预设、说明、运行通知和关注项一起复制，目标项目里都齐时没有警告", async () => {
		const { from, to } = await pair("ok");
		await accounts.member(from, users.owner.id, "project_admin");
		await accounts.member(to, users.owner.id, "project_admin");
		await populate(from, users.owner.headers);
		await populate(to, users.owner.headers);
		const id = await source(from, users.owner.headers, "源");

		const preset = await call("POST", `/orchestrations/${id}/presets`, users.owner.headers, {
			name: "日常",
			params: [{ name: "host", value: "a" }],
		});
		expect(preset.status, JSON.stringify(preset.body)).toBe(201);
		const patched = await call("PATCH", `/orchestrations/${id}`, users.owner.headers, {
			run_notification: { bot: "hook", title: "发布", note: "说明" },
		});
		expect(patched.status, JSON.stringify(patched.body)).toBe(200);

		const copy = await call("POST", `/orchestrations/${id}/copy`, users.owner.headers, {
			name: "副本",
			project: to,
		});
		expect(copy.status, JSON.stringify(copy.body)).toBe(201);
		expect(copy.body).toMatchObject({
			name: "副本",
			description: "说明",
			project: to,
			head_version: 1,
			run_notification: { bot: "hook", title: "发布", note: "说明", trigger: "failed" },
			warnings: [],
		});

		// 第 1 版就是源场景最新版本的原样复制。
		const sourceHead = await call("GET", `/orchestrations/${id}/versions/1`, users.owner.headers);
		const copiedHead = await call(
			"GET",
			`/orchestrations/${copy.body.id as string}/versions/1`,
			users.owner.headers,
		);
		expect(copiedHead.status).toBe(200);
		expect(copiedHead.body.document).toEqual(sourceHead.body.document);

		// 运行预设跟着复制：名称、值不变，引用的是目标项目里的密钥（名字）。
		const presets = await call(
			"GET",
			`/orchestrations/${copy.body.id as string}/presets`,
			users.owner.headers,
		);
		expect(presets.body.presets).toHaveLength(1);
		expect((presets.body.presets as Array<unknown>)[0]).toMatchObject({
			name: "日常",
			params: [{ name: "host", value: "a" }],
		});
	});

	it("源项目只读、目标项目有编辑：可以复制", async () => {
		const { from, to } = await pair("reader");
		await accounts.member(from, users.owner.id, "project_admin");
		await accounts.member(from, users.reader.id, "read_only");
		await accounts.member(to, users.reader.id, "editor");
		const id = await source(from, users.owner.headers, "源");

		const copy = await call("POST", `/orchestrations/${id}/copy`, users.reader.headers, {
			name: "副本",
			project: to,
		});
		expect(copy.status, JSON.stringify(copy.body)).toBe(201);
		expect(copy.body.project).toBe(to);
	});

	it("源项目没有读：404，目标项目里什么都没建", async () => {
		const { from, to } = await pair("nosource");
		await accounts.member(from, users.owner.id, "project_admin");
		await accounts.member(to, users.owner.id, "editor");
		// 陌生人在目标项目里有编辑，但不是源项目的成员。
		await accounts.member(to, users.stranger.id, "editor");
		const id = await source(from, users.owner.headers, "源");

		const copy = await call("POST", `/orchestrations/${id}/copy`, users.stranger.headers, {
			name: "副本",
			project: to,
		});
		expect(copy.status).toBe(404);
		expect(expectError(copy, "not_found").message).toBe(ACCESS_NOT_FOUND_MESSAGE);
		expect(await namesIn(to, users.owner.headers)).not.toContain("副本");
	});

	it("目标项目没有编辑：403，目标项目里什么都没建", async () => {
		const { from, to } = await pair("noedit");
		await accounts.member(from, users.owner.id, "project_admin");
		await accounts.member(to, users.owner.id, "editor");
		// 编辑者在源项目里是编辑，在目标项目里只读。
		await accounts.member(from, users.editor.id, "editor");
		await accounts.member(to, users.editor.id, "read_only");
		const id = await source(from, users.owner.headers, "源");

		const copy = await call("POST", `/orchestrations/${id}/copy`, users.editor.headers, {
			name: "副本",
			project: to,
		});
		expect(copy.status).toBe(403);
		expect(expectError(copy, "forbidden").message).toContain("编辑");
		expect(await namesIn(to, users.owner.headers)).not.toContain("副本");
		// 源项目里也没有多出一个副本（复制没有退回到源项目）。
		expect(await namesIn(from, users.owner.headers)).not.toContain("副本");
	});

	it("目标项目不存在或这个凭据看不到：404", async () => {
		const { from, to } = await pair("notarget");
		await accounts.member(from, users.owner.id, "project_admin");
		await accounts.member(to, users.owner.id, "editor");
		// 局外人只读源项目，不是目标项目的成员。
		await accounts.member(from, users.outsider.id, "read_only");
		// 限定了源项目的个人令牌：看不到别的项目里发生了什么。
		await accounts.member(from, users.owner.id, "project_admin");
		const id = await source(from, users.owner.headers, "源");

		const cases: Array<[string, Headers, string]> = [
			["不是目标项目的成员", users.outsider.headers, to],
			["平台管理员", users.platform.headers, "no-such-project"],
			["源项目的项目令牌", await projectTokenOf(from), to],
			["限定了源项目的个人令牌", await limitedTokenOf(from), to],
		];
		for (const [label, headers, project] of cases) {
			const copy = await call("POST", `/orchestrations/${id}/copy`, headers, {
				name: `副本-${label}`,
				project,
			});
			expect(copy.status, label).toBe(404);
			expect(expectError(copy, "not_found").message, label).toBe(ACCESS_NOT_FOUND_MESSAGE);
		}
	});

	it("目标项目里有同名场景（含已归档的）：409 name_taken；同一个项目里复制不查重", async () => {
		const { from, to } = await pair("taken");
		await accounts.member(from, users.owner.id, "project_admin");
		await accounts.member(to, users.owner.id, "editor");
		const id = await source(from, users.owner.headers, "源");

		await call("POST", `/projects/${to}/orchestrations`, users.owner.headers, { name: "副本" });
		const taken = await call("POST", `/orchestrations/${id}/copy`, users.owner.headers, {
			name: "副本",
			project: to,
		});
		expect(taken.status).toBe(409);
		expectError(taken, "name_taken");

		// 已归档的场景也占着这个名字：复制进去会在列表、搜索里撞成两个。
		const archived = await call("POST", `/projects/${to}/orchestrations`, users.owner.headers, {
			name: "旧副本",
		});
		await call(
			"POST",
			`/orchestrations/${archived.body.id as string}/archive`,
			users.owner.headers,
		);
		const archivedTaken = await call("POST", `/orchestrations/${id}/copy`, users.owner.headers, {
			name: "旧副本",
			project: to,
		});
		expect(archivedTaken.status).toBe(409);
		expectError(archivedTaken, "name_taken");
		expect(await namesIn(to, users.owner.headers)).not.toContain("副本");

		// 同一个项目里复制不查重（原来的行为）：名字和占着的一样也可以。
		const same = await call("POST", `/orchestrations/${id}/copy`, users.owner.headers, {
			name: "副本",
		});
		expect(same.status, JSON.stringify(same.body)).toBe(201);
		expect(same.body.project).toBe(from);
	});

	it("目标项目里缺 Agent、节点包、飞书机器人：复制的警告按目标项目算，预检阻断触发", async () => {
		const { from, to } = await pair("missing");
		await accounts.member(from, users.owner.id, "project_admin");
		await accounts.member(to, users.owner.id, "editor");
		await populate(from, users.owner.headers);
		const id = await source(from, users.owner.headers, "源");
		await call("PATCH", `/orchestrations/${id}`, users.owner.headers, {
			run_notification: { bot: "hook" },
		});

		const copy = await call("POST", `/orchestrations/${id}/copy`, users.owner.headers, {
			name: "副本",
			project: to,
		});
		expect(copy.status, JSON.stringify(copy.body)).toBe(201);
		const codes = (copy.body.warnings as Array<{ code: string }>).map((w) => w.code);
		expect(codes).toContain("agent_not_registered");
		expect(codes).toContain("package_version_missing");
		expect(codes).toContain("run_notification_bot_not_registered");

		const copyId = copy.body.id as string;
		const preflight = await call("GET", `/orchestrations/${copyId}/preflight`, users.owner.headers);
		expect(preflight.status).toBe(200);
		const problems = (preflight.body.problems as Array<{ code: string }>).map((p) => p.code);
		expect(problems).toContain("agent_not_registered");
		expect(problems).toContain("package_version_missing");
		const warnings = (preflight.body.warnings as Array<{ code: string }>).map((w) => w.code);
		expect(warnings).toContain("run_notification_bot_not_registered");

		const trigger = await call("POST", `/orchestrations/${copyId}/runs`, users.owner.headers, {
			params: { host: "a" },
		});
		expect(trigger.status).toBe(400);
		expectError(trigger, "invalid_orchestration");
	});

	it("项目密钥只复制名字引用：目标项目里没有，触发用预设时才知道", async () => {
		const { from, to } = await pair("secret");
		await accounts.member(from, users.owner.id, "project_admin");
		await accounts.member(to, users.owner.id, "project_admin");
		await populate(to, users.owner.headers);
		const id = await source(from, users.owner.headers, "源");
		// 源项目里有一个密钥，预设引用它。
		const secret = await call("PUT", `/projects/${from}/secrets/preset-host`, users.owner.headers, {
			value: "a",
		});
		expect(secret.status, JSON.stringify(secret.body)).toBe(201);
		const preset = await call("POST", `/orchestrations/${id}/presets`, users.owner.headers, {
			name: "日常",
			params: [{ name: "host", secret_ref: "preset-host" }],
		});
		expect(preset.status, JSON.stringify(preset.body)).toBe(201);

		const copy = await call("POST", `/orchestrations/${id}/copy`, users.owner.headers, {
			name: "副本",
			project: to,
		});
		expect(copy.status, JSON.stringify(copy.body)).toBe(201);
		const copyId = copy.body.id as string;
		// 引用原样复制，密钥的值没有跟着来：目标项目里没有，触发用这个预设时 400。
		const presets = await call("GET", `/orchestrations/${copyId}/presets`, users.owner.headers);
		const copied = (presets.body.presets as Array<{ id: string; name: string }>).find(
			(p) => p.name === "日常",
		);
		expect(copied).toBeDefined();
		const presetId = (copied as { id: string }).id;
		const trigger = await call("POST", `/orchestrations/${copyId}/runs`, users.owner.headers, {
			params: {},
			preset: presetId,
		});
		expect(trigger.status).toBe(400);
		expectError(trigger, "secret_not_found");
	});

	it("平台管理员的写记录写在源项目，带上副本所在的项目：跨项目时是目标，同项目时是自身", async () => {
		const { from, to } = await pair("record");
		// 平台管理员不是这两个项目的成员：复制靠的是平台管理员的权限，所以会留记录。
		await populate(from, users.platform.headers);
		const id = await source(from, users.platform.headers, "源");

		const across = await call("POST", `/orchestrations/${id}/copy`, users.platform.headers, {
			name: "跨项目副本",
			project: to,
		});
		expect(across.status, JSON.stringify(across.body)).toBe(201);
		const same = await call("POST", `/orchestrations/${id}/copy`, users.platform.headers, {
			name: "同项目副本",
		});
		expect(same.status, JSON.stringify(same.body)).toBe(201);

		// 一条请求一条记录，都写在源项目里（记录的是源场景上的那次写）。
		const records = await call("GET", `/projects/${from}/admin-actions`, users.platform.headers);
		expect(records.status, JSON.stringify(records.body)).toBe(200);
		interface Copied {
			kind: "scenario_copied";
			copy_id: string;
			copy_project: string;
		}
		interface AdminRecord {
			resource_id: string | null;
			done: Copied | null;
		}
		const actions = (records.body.actions as AdminRecord[]).filter(
			(a): a is AdminRecord & { done: Copied } => a.done?.kind === "scenario_copied",
		);
		const copiedOf = (copyId: string) => actions.find((a) => a.done.copy_id === copyId)?.done;
		// 跨项目：副本在目标项目（链接拼得对，记录里也看得出去了哪）；同项目：就是记录所在的项目。
		expect(copiedOf(across.body.id as string)?.copy_project).toBe(to);
		expect(copiedOf(same.body.id as string)?.copy_project).toBe(from);
		expect(actions.every((a) => a.resource_id === id)).toBe(true);
		// 目标项目里没有第二条：记录跟着请求所定位的源场景走。
		const target = await call("GET", `/projects/${to}/admin-actions`, users.platform.headers);
		expect(target.status, JSON.stringify(target.body)).toBe(200);
		expect(
			(target.body.actions as AdminRecord[]).filter((a) => a.done?.kind === "scenario_copied"),
		).toEqual([]);
	});
});
