import {
	agentsApi,
	authApi,
	type LogChunk,
	logsApi,
	orchestrationsApi,
	pendingOperationsApi,
} from "@sfly/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, callApi } from "./api";
import { setCurrentUser, setSessionExpiredHandler } from "./identity";
import { openEventSource } from "./sse";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("开发环境下按契约校验响应", () => {
	it("响应不符合契约时抛出 contract_violation 的 ApiError（页面显示为错误状态），details 是 zod issues", async () => {
		vi.stubGlobal("fetch", async () =>
			Response.json({
				agents: "不是列表",
				control_plane_version: "0.3.0",
				min_agent_version: "0.2.0",
				rejected_agents: [],
			}),
		);

		const error = await callApi(agentsApi.list, { params: { project: "default" } }).catch(
			(e: unknown) => e,
		);

		expect(error).toBeInstanceOf(ApiError);
		expect(error).toMatchObject({
			status: 200,
			code: "contract_violation",
			method: "GET",
			path: "/projects/default/agents",
			details: [expect.objectContaining({ path: ["agents"] })],
		});
	});

	it("符合契约时返回响应体", async () => {
		const body = {
			agents: [],
			control_plane_version: "0.3.0",
			min_agent_version: "0.2.0",
			rejected_agents: [],
		};
		vi.stubGlobal("fetch", async () => Response.json(body));

		await expect(callApi(agentsApi.list, { params: { project: "default" } })).resolves.toEqual(
			body,
		);
	});

	it("事件不符合契约时在控制台报错并丢弃，符合的照常分发", async () => {
		const valid: LogChunk = { task_id: "t1", lines: [], offset: 0 };
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				const text = [
					`event: logs\ndata: ${JSON.stringify({ task_id: 1 })}\n\n`,
					`event: logs\ndata: ${JSON.stringify(valid)}\n\n`,
				].join("");
				controller.enqueue(new TextEncoder().encode(text));
			},
		});
		vi.stubGlobal(
			"fetch",
			async () => new Response(stream, { headers: { "content-type": "text/event-stream" } }),
		);
		const reported = vi.spyOn(console, "error").mockImplementation(() => {});
		const received: LogChunk[] = [];

		const close = openEventSource(
			logsApi.events,
			{ params: { id: "t1" }, query: {} },
			{ logs: (event) => received.push(event) },
		);
		await vi.waitFor(() => expect(received).toEqual([valid]));
		close();

		expect(reported).toHaveBeenCalledOnce();
	});
});

describe("请求拿到 401：登录着的人回到登录页", () => {
	const expired = vi.fn();
	const USER = {
		id: "u1",
		login_name: "root",
		display_name: "管理员",
		is_platform_admin: true,
		scopes: [],
	};
	const unauthorized = () =>
		Response.json({ error: { code: "unauthorized", message: "凭据无效" } }, { status: 401 });
	afterEach(() => {
		setSessionExpiredHandler(undefined);
		setCurrentUser(null);
		expired.mockReset();
	});

	it("接口请求拿到 401：本来登录着就通知（请求照常以 401 失败）；没登录的不通知", async () => {
		setSessionExpiredHandler(expired);
		vi.stubGlobal("fetch", async () => unauthorized());

		setCurrentUser(null);
		await expect(callApi(agentsApi.list, { params: { project: "default" } })).rejects.toMatchObject(
			{ status: 401 },
		);
		expect(expired).not.toHaveBeenCalled();

		// 本来登录着：这个 401 之后问一次 GET /auth/me，也是 401（登录真的失效了）才通知。
		setCurrentUser(USER);
		await expect(callApi(agentsApi.list, { params: { project: "default" } })).rejects.toMatchObject(
			{ status: 401 },
		);
		await vi.waitFor(() => expect(expired).toHaveBeenCalledTimes(1));
	});

	it("事件流重连拿到 401（登录失效之后控制面关掉了流）：同样通知，订阅随后停止", async () => {
		setSessionExpiredHandler(expired);
		setCurrentUser(USER);
		let calls = 0;
		vi.stubGlobal("fetch", async () => {
			calls++;
			return unauthorized();
		});

		const close = openEventSource(logsApi.events, { params: { id: "t1" }, query: {} }, {});
		await vi.waitFor(() => expect(expired).toHaveBeenCalledTimes(1));
		close();
		// 事件流重连一次 + 问 GET /auth/me 一次；订阅随后停止，不再重连。
		expect(calls).toBe(2);
	});

	it("登录页上登录失败的 401 不通知（还没登录）", async () => {
		setSessionExpiredHandler(expired);
		setCurrentUser(null);
		vi.stubGlobal("fetch", async () =>
			Response.json(
				{ error: { code: "invalid_credentials", message: "登录名或密码不对" } },
				{ status: 401 },
			),
		);
		await expect(
			callApi(authApi.login, { body: { login_name: "root", password: "x" } }),
		).rejects.toMatchObject({ status: 401 });
		expect(expired).not.toHaveBeenCalled();
	});
});

describe("待批准的操作（#496）：按状态码认，不按字段", () => {
	const operation = {
		id: "7b0f3a52-6f0e-4c1a-9a51-2d8e6c4b1f90",
		project: "default",
		session_id: "0c9d6b0a-2f4e-4a53-9e6b-7d1f3a5c8e21",
		kind: "scenario",
		method: "POST",
		path: "/orchestrations/x/versions",
		reason: "没勾选",
		summary: { state: "none" },
		agents: null,
		status: "succeeded",
		requested_by: "小编",
		created_at: "2026-11-30T00:00:00.000Z",
		decided_by: "小审",
		decided_at: "2026-11-30T00:01:00.000Z",
		result: { status: 201 },
		outcome: null,
	};

	it("批准的 200 带着 pending_operation：照常返回，不当成「等人批准」", async () => {
		vi.stubGlobal("fetch", async () =>
			Response.json({ pending_operation: operation, response: { number: 2 } }),
		);
		const decided = await callApi(pendingOperationsApi.approve, {
			params: { id: operation.session_id, operation: operation.id },
		});
		expect(decided.pending_operation.status).toBe("succeeded");
	});

	it("可以批准的接口回 202：当作出错，不当成原来的响应", async () => {
		vi.stubGlobal("fetch", async () =>
			Response.json(
				{
					pending_operation: { ...operation, status: "pending", result: null },
					message: "等人批准",
				},
				{ status: 202 },
			),
		);
		await expect(
			callApi(orchestrationsApi.saveVersion, {
				params: { id: "x" },
				body: { base_version: 1, document: { nodes: [], edges: [] } as never },
			}),
		).rejects.toThrow("待批准");
	});
});
