import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	ApiError,
	CLIENT_VERSION,
	type ClientOptions,
	createClient,
	type OrchestrationDocument,
	type VersionMismatch,
} from "@sfly/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	type FinishedRun,
	observedClient,
	seedFinishedRun,
	startClientControlPlane,
} from "./support/client.js";
import { eventually } from "./support/eventually.js";
import { startFakeFeishu } from "./support/fake-feishu.js";
import { type RecordingProxy, startRecordingProxy } from "./support/recording-proxy.js";
import { makeTempDir } from "./support/temp-dir.js";
import type { TestControlPlane } from "./support/test-control-plane.js";

/** 不是 202 的待批准操作的响应（这里用的是人的凭据，不会收到 202）。 */
function settled<T extends object>(response: T): Exclude<T, { pending_operation: unknown }> {
	if ("pending_operation" in response) throw new Error("意外收到了待批准的操作");
	return response as Exclude<T, { pending_operation: unknown }>;
}

/** 客户端带的令牌是这个用户的（测试控制面默认凭据里的用户，显示名就是它）：记下的触发人、作者、取消人都是它。 */
const USER = "小明";
const CLIENT_TAG = `sfly-client/${CLIENT_VERSION}`;

const document = (env: string): OrchestrationDocument => ({
	nodes: [{ id: "entry", kind: "entry", params: [{ name: "env", type: "string", default: env }] }],
});

const rejection = (promise: Promise<unknown>) =>
	promise.then(
		() => {
			throw new Error("调用没有失败");
		},
		(error: unknown) => error,
	);

describe("API 客户端的写操作", () => {
	let cp: TestControlPlane;
	let seeded: FinishedRun;
	const proxies: RecordingProxy[] = [];

	beforeAll(async () => {
		({ cp } = await startClientControlPlane());
		seeded = await seedFinishedRun(cp);
	});
	afterAll(async () => {
		await Promise.all(proxies.map((proxy) => proxy.close()));
		await cp.close();
	});

	/** 经记录请求的代理连控制面的客户端：默认带 {@link USER} 的个人令牌，`token: undefined` 时不带。 */
	async function through(options: Omit<ClientOptions, "baseUrl"> = {}) {
		const proxy = await startRecordingProxy(cp.httpUrl);
		proxies.push(proxy);
		return {
			proxy,
			...observedClient({ baseUrl: proxy.url, token: await cp.users.token(USER), ...options }),
		};
	}

	describe("运行", () => {
		it("带参数触发场景并拿到运行 id，运行记录里的触发人是令牌的用户", async () => {
			const { client } = await through();
			const run = settled(
				await client.runs.trigger({
					params: { id: seeded.scenarioId },
					body: { params: { env: "prod" } },
				}),
			);
			expect(run).toMatchObject({
				orchestration_id: seeded.scenarioId,
				status: "running",
				triggered_by: USER,
				triggered_via: null,
				params: { env: "prod" },
			});

			const { runs } = await client.runs.listForOrchestration({
				params: { id: seeded.scenarioId },
			});
			expect(runs.find((r) => r.id === run.id)).toMatchObject({ triggered_by: USER });
			expect((await client.runs.get({ params: { id: run.id } })).triggered_by).toBe(USER);
		});

		it("不带请求体触发等于没有参数", async () => {
			const { client } = await through();
			const run = settled(await client.runs.trigger({ params: { id: seeded.scenarioId } }));
			expect(run.triggered_by).toBe(USER);
			expect(run.params).toEqual({ env: "staging" });
		});

		it("取消运行：返回取消后的视图，取消人是令牌的用户，运行最终 cancelled", async () => {
			const { client } = await through();
			const run = settled(await client.runs.trigger({ params: { id: seeded.scenarioId } }));

			const cancelled = settled(await client.runs.cancel({ params: { id: run.id } }));
			expect(cancelled.cancel).toMatchObject({ requested_by: USER });
			await eventually(async () => {
				expect((await client.runs.get({ params: { id: run.id } })).status).toBe("cancelled");
			});

			const again = await rejection(client.runs.cancel({ params: { id: run.id } }));
			expect(again).toBeInstanceOf(ApiError);
			expect(again).toMatchObject({ status: 409, code: "run_not_running", method: "POST" });
		});

		it("控制面拒绝写操作时抛出带控制面错误码的 ApiError", async () => {
			const { client } = await through();
			const missing = await rejection(client.runs.trigger({ params: { id: randomUUID() } }));
			expect(missing).toBeInstanceOf(ApiError);
			expect(missing).toMatchObject({ status: 404, method: "POST" });

			const offline = await rejection(
				client.agents.updateNow({ params: { project: "default", name: "agent-a" } }),
			);
			expect(offline).toMatchObject({ status: 409, code: "agent_offline" });
		});
	});

	describe("场景", () => {
		it("创建、改名、复制、归档和恢复场景", async () => {
			const { client } = await through();
			const created = await client.orchestrations.create({
				params: { project: "default" },
				body: { name: "看板场景", description: "自建页面用" },
			});
			expect(created).toMatchObject({
				name: "看板场景",
				description: "自建页面用",
				head_version: 0,
				archived_at: null,
			});
			const params = { id: created.id };

			const renamed = await client.orchestrations.update({ params, body: { name: "改名后" } });
			expect(renamed).toMatchObject({ id: created.id, name: "改名后", description: "自建页面用" });

			await client.orchestrations.saveVersion({
				params,
				body: { base_version: 0, document: document("staging") },
			});
			const copy = await client.orchestrations.copy({ params, body: { name: "副本" } });
			expect(copy).toMatchObject({ name: "副本", head_version: 1 });
			expect(copy.id).not.toBe(created.id);

			const archived = await client.orchestrations.archive({ params });
			expect(archived.archived_at).not.toBeNull();
			const visible = async (archivedOnly: boolean) =>
				(
					await client.orchestrations.list({
						params: { project: "default" },
						query: { archived: archivedOnly ? "true" : "false" },
					})
				).orchestrations;
			expect((await visible(false)).map((o) => o.id)).not.toContain(created.id);
			expect((await visible(true)).map((o) => o.id)).toContain(created.id);

			const restored = settled(await client.orchestrations.unarchive({ params }));
			expect(restored.archived_at).toBeNull();
			expect((await visible(false)).map((o) => o.id)).toContain(created.id);
		});

		it("保存场景版本，再恢复旧版本：恢复追加一个新版本，作者是令牌的用户", async () => {
			const { client } = await through();
			const { id } = await client.orchestrations.create({
				params: { project: "default" },
				body: { name: "版本场景" },
			});
			const params = { id };

			// 会话令牌越权时这几个接口返回 202 的待批准操作（#496）：自建脚本用 `"pending_operation" in 响应` 分开两种。
			const first = settled(
				await client.orchestrations.saveVersion({
					params,
					body: { base_version: 0, document: document("staging") },
				}),
			);
			const second = settled(
				await client.orchestrations.saveVersion({
					params,
					body: { base_version: first.number, document: document("prod") },
				}),
			);
			expect([first.number, second.number]).toEqual([1, 2]);
			expect([first.author, second.author]).toEqual([USER, USER]);

			const restored = settled(
				await client.orchestrations.restoreVersion({
					params: { id, number: "1" },
				}),
			);
			expect(restored.number).toBe(3);
			expect(restored.document).toEqual(first.document);
			const { versions } = await client.orchestrations.versions({ params });
			expect(versions.map((v) => [v.number, v.author])).toEqual([
				[3, USER],
				[2, USER],
				[1, USER],
			]);

			const stale = await rejection(
				client.orchestrations.saveVersion({
					params,
					body: { base_version: 1, document: document("dev") },
				}),
			);
			expect(stale).toBeInstanceOf(ApiError);
			expect(stale).toMatchObject({ status: 409, code: "version_conflict" });
		});
	});

	describe("飞书机器人", () => {
		it("新建、修改、发送测试消息、删除", async () => {
			const feishu = await startFakeFeishu();
			try {
				const { client } = await through();
				const created = await client.feishuBots.create({
					params: { project: "default" },
					body: { name: "看板群", webhook_url: feishu.webhookUrl("a") },
				});
				expect(created.name).toBe("看板群");
				expect(
					(await client.feishuBots.list({ params: { project: "default" } })).bots.map(
						(b) => b.name,
					),
				).toEqual(["看板群"]);

				const params = { project: "default", name: "看板群" };
				const replaced = await client.feishuBots.replaceWebhook({
					params,
					body: { webhook_url: feishu.webhookUrl("b") },
				});
				expect(replaced.name).toBe("看板群");

				const sent = await client.feishuBots.test({ params });
				expect(sent).toMatchObject({ ok: true, next_step: null });
				expect(feishu.requests.map((r) => r.path)).toEqual(["/open-apis/bot/v2/hook/b"]);
				expect(await client.feishuBots.references({ params })).toEqual({ scenarios: [] });

				expect(await client.feishuBots.remove({ params })).toBeUndefined();
				expect((await client.feishuBots.list({ params: { project: "default" } })).bots).toEqual([]);
				const gone = await rejection(client.feishuBots.remove({ params }));
				expect(gone).toBeInstanceOf(ApiError);
				expect(gone).toMatchObject({ status: 404, code: "not_found", method: "DELETE" });
			} finally {
				await feishu.close();
			}
		});
	});

	describe("没有令牌", () => {
		it.each([
			["没有给令牌", undefined],
			["令牌是空字符串", ""],
			["令牌只有空白", "  "],
			["令牌函数返回 undefined", () => undefined],
			["令牌函数返回空白", () => " "],
		])("%s：每个写操作照发，控制面 401，抛出错误码 unauthorized 的 ApiError，说明里有 sfly login", async (_, token) => {
			const { client, proxy } = await through({ token });
			const params = { id: seeded.scenarioId };
			const writes = {
				"POST /projects/:project/orchestrations": () =>
					client.orchestrations.create({
						params: { project: "default" },
						body: { name: "不会创建" },
					}),
				"PATCH /orchestrations/:id": () =>
					client.orchestrations.update({ params, body: { name: "不会改名" } }),
				"POST /orchestrations/:id/runs": () => client.runs.trigger({ params }),
				"POST /runs/:id/cancel": () => client.runs.cancel({ params: { id: seeded.runId } }),
				"DELETE /projects/:project/feishu-bots/:name": () =>
					client.feishuBots.remove({ params: { project: "default", name: "群" } }),
				"POST /projects/:project/agents/:name/update-now": () =>
					client.agents.updateNow({ params: { project: "default", name: "agent-a" } }),
			};
			for (const [route, attempt] of Object.entries(writes)) {
				const failure = await rejection(attempt());
				expect(failure, route).toBeInstanceOf(ApiError);
				expect(failure, route).toMatchObject({ status: 401, code: "unauthorized" });
				expect((failure as ApiError).message, route).toContain("sfly login");
			}
			expect(proxy.requests).toHaveLength(Object.keys(writes).length);
			for (const request of proxy.requests) {
				expect(request.headers.authorization, `${request.method} ${request.path}`).toBeUndefined();
			}
		});
	});

	describe("x-sfly-client", () => {
		it("每个请求都带 sfly-client/<版本>：读、写、下载、失败的请求，带不带令牌", async () => {
			const withToken = await through();
			const without = await through({ token: undefined });
			expect(CLIENT_VERSION).toMatch(/^\d+\.\d+\.\d+/);

			await withToken.client.system.health();
			await withToken.client.runs.trigger({ params: { id: seeded.scenarioId } });
			await withToken.client.request(
				{ method: "GET", path: "/runs/:id/logs/download", kind: "download" },
				{ params: { id: seeded.runId } },
			);
			await rejection(withToken.client.orchestrations.get({ params: { id: randomUUID() } }));
			// 不带令牌的读和写：控制面 401，请求照样带着客户端版本。
			expect(
				await rejection(without.client.orchestrations.list({ params: { project: "default" } })),
			).toMatchObject({ status: 401, code: "unauthorized" });
			expect(
				await rejection(without.client.runs.cancel({ params: { id: seeded.runId } })),
			).toMatchObject({ status: 401, code: "unauthorized" });

			expect(withToken.proxy.requests).toHaveLength(4);
			expect(without.proxy.requests).toHaveLength(2);
			for (const request of [...withToken.proxy.requests, ...without.proxy.requests]) {
				expect(request.headers["x-sfly-client"], `${request.method} ${request.path}`).toBe(
					CLIENT_TAG,
				);
			}
		});
	});
});

describe("控制面版本和客户端版本不一致时警告", () => {
	const started: TestControlPlane[] = [];
	const cleanups: Array<() => Promise<void>> = [];
	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all(started.splice(0).map((cp) => cp.close()));
		await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
	});
	async function controlPlane(
		version?: string,
		options: Parameters<typeof startClientControlPlane>[0] = {},
	) {
		const { cp } = await startClientControlPlane(
			version === undefined ? options : { ...options, version },
		);
		started.push(cp);
		return cp;
	}

	it("每个客户端实例回调恰好一次，带两边的版本和重新安装的办法，请求照常进行", async () => {
		const cp = await controlPlane("9.9.9");
		const mismatches: VersionMismatch[] = [];
		const client = createClient({
			baseUrl: cp.httpUrl,
			token: await cp.users.token(),
			onVersionMismatch: (mismatch) => mismatches.push(mismatch),
		});

		expect((await client.system.health()).status).toBe("ok");
		await Promise.all([
			client.orchestrations.list({ params: { project: "default" } }),
			client.orchestrations.list({ params: { project: "default" } }),
		]);
		const created = await client.orchestrations.create({
			params: { project: "default" },
			body: { name: "照常写入" },
		});
		expect(created.name).toBe("照常写入");
		const failure = await rejection(client.orchestrations.get({ params: { id: randomUUID() } }));
		expect(failure).toBeInstanceOf(ApiError);

		expect(mismatches).toHaveLength(1);
		const [mismatch] = mismatches;
		expect(mismatch).toMatchObject({ clientVersion: CLIENT_VERSION, controlPlaneVersion: "9.9.9" });
		expect(mismatch?.message).toContain(CLIENT_VERSION);
		expect(mismatch?.message).toContain("9.9.9");
		expect(mismatch?.message).toContain("重新安装");
	});

	it("地址是绝对地址时，警告里的 npm install 命令指向这个控制面真正提供的安装包", async () => {
		const dir = await makeTempDir("sfly-client-warning-");
		cleanups.push(() => rm(dir, { recursive: true, force: true }));
		await writeFile(join(dir, "sfly-client-9.9.9.tgz"), "安装包内容");
		const cp = await controlPlane("9.9.9", { clientPackageDir: dir });
		const mismatches: VersionMismatch[] = [];
		const client = createClient({
			baseUrl: cp.httpUrl,
			onVersionMismatch: (mismatch) => mismatches.push(mismatch),
		});

		await client.system.health();

		const url = `${cp.httpUrl}/client/9.9.9/sfly-client-9.9.9.tgz`;
		expect(mismatches[0]?.message).toContain(`npm install ${url}`);
		expect(await (await fetch(url)).text()).toBe("安装包内容");
	});

	it("地址是路径（同源页面）时没有可复制的地址，只写重新安装的办法", async () => {
		const cp = await controlPlane("9.9.9");
		const mismatches: VersionMismatch[] = [];
		const client = createClient({
			baseUrl: "/api",
			fetch: (url, init) => fetch(`${cp.httpUrl}${url.replace(/^\/api/, "")}`, init),
			onVersionMismatch: (mismatch) => mismatches.push(mismatch),
		});

		await client.system.health();

		expect(mismatches).toHaveLength(1);
		expect(mismatches[0]?.message).toContain("9.9.9");
		expect(mismatches[0]?.message).toContain("重新安装");
		expect(mismatches[0]?.message).not.toContain("npm install");
	});

	it("不同的客户端实例各警告一次", async () => {
		const cp = await controlPlane("9.9.9");
		const counts = [0, 0];
		const clients = counts.map((_, i) =>
			createClient({
				baseUrl: cp.httpUrl,
				onVersionMismatch: () => {
					counts[i] = (counts[i] ?? 0) + 1;
				},
			}),
		);
		for (const client of clients) {
			await client.system.health();
			await client.system.health();
		}
		expect(counts).toEqual([1, 1]);
	});

	it("没有给回调时默认 console.warn，同样只警告一次", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const cp = await controlPlane("9.9.9");
		const client = createClient({ baseUrl: cp.httpUrl, token: await cp.users.token() });
		await client.system.health();
		await client.orchestrations.list({ params: { project: "default" } });

		expect(warn).toHaveBeenCalledTimes(1);
		const [message] = warn.mock.calls[0] ?? [];
		expect(message).toContain(CLIENT_VERSION);
		expect(message).toContain("9.9.9");
	});

	it("版本一致时不警告", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const cp = await controlPlane();
		expect(cp.version).toBe(CLIENT_VERSION);
		const mismatches: VersionMismatch[] = [];
		const client = createClient({
			baseUrl: cp.httpUrl,
			token: await cp.users.token(),
			onVersionMismatch: (mismatch) => mismatches.push(mismatch),
		});
		await client.system.health();
		await client.orchestrations.create({
			params: { project: "default" },
			body: { name: "版本一致" },
		});
		await rejection(client.orchestrations.get({ params: { id: randomUUID() } }));
		const defaulted = createClient({ baseUrl: cp.httpUrl });
		await defaulted.system.health();

		expect(mismatches).toEqual([]);
		expect(warn).not.toHaveBeenCalled();
	});
});
