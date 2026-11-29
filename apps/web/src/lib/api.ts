import {
	ApiError,
	createClient,
	type FetchLike,
	isPendingOperation,
	type RouteInput,
} from "@sfly/client";
import {
	type DownloadDef,
	type EndpointDef,
	type EndpointInput,
	type EndpointResponse,
	PendingOperationAccepted,
	queryKey,
	type RouteDef,
	settledSchema,
} from "@sfly/schema";
import { queryOptions } from "@tanstack/react-query";
import type { z } from "zod";
import { observeControlPlaneTime } from "./control-plane-time";
import { noteUnauthorized } from "./identity";

export { ApiError };

const API_BASE = "/api";

/**
 * 控制台的请求层，建立在 API 客户端（@sfly/client）之上。浏览器请求同源的 `/api/*`：生产环境由控制面
 * 直接处理（去掉前缀后按原路由处理，见 apps/server/src/http/web-app.ts），开发时由 vite 原样代理到控制面
 * （vite.config.ts）。
 *
 * 所有请求都走契约（@sfly/schema 的 http 模块，ADR 0007），没有手写的接口函数和类型：
 *
 *   const agents = useQuery(apiQuery(agentsApi.list));                           // 查询
 *   await callApi(packagesApi.version, { params: { project: PROJECT, name, version } });         // 直接调用
 *   queryClient.invalidateQueries({ queryKey: domainKey(packagesApi.list) });   // 按领域失效
 *   <a href={apiUrl(logsApi.download, { params: { id } })}>                     // 下载链接
 *   openEventSource(logsApi.runEvents, { params: { id } }, { logs: (chunk) => … }); // SSE（./sse.ts）
 *
 * 类型由契约推导，开发环境（vite dev）下响应会按契约解析，不符合时抛出 code 为
 * `contract_violation` 的 ApiError（页面上显示为错误状态，details 是 zod issues）。
 */
/**
 * 浏览器的 `fetch`，加一步：拿到 401 就告诉身份模块（`noteUnauthorized`）。接口请求、下载和事件流的重连都经过这里：
 * 登录失效（空闲期限到了、被注销、被停用）之后，事件流重连时拿到 401 订阅就停了，页面不能停在原处不动。
 */
const watchedFetch: FetchLike = async (url, init) => {
	const response = await globalThis.fetch(url, init);
	if (response.status === 401) noteUnauthorized();
	return response;
};

export const apiClient = createClient({
	baseUrl: API_BASE,
	fetch: watchedFetch,
	onControlPlaneTime: observeControlPlaneTime,
});

const routeInput = (input: unknown) => input as RouteInput | undefined;

/** 按契约调用接口（约定见 packages/schema/src/http/contract.ts）。 */
export async function callApi<E extends EndpointDef>(
	def: E,
	...[input]: InputArgs<E>
): Promise<Settled<EndpointResponse<E>>> {
	const response = await send(def, input);
	// 202 的待批准操作（#496）只发给会话令牌的越权请求：控制台用登录，不会收到；真收到了就当作出错，不当成原来的响应。
	// 按客户端收到时的状态码认（`isPendingOperation`），不看响应体的字段：批准、拒绝的 200 也带着 `pending_operation`。
	if (isPendingOperation<unknown>(response)) {
		throw new Error("请求变成了待批准的操作，等人批准");
	}
	return response as Settled<EndpointResponse<E>>;
}

/** 去掉 202 待批准操作的响应（#496）：控制台不会收到它，见 {@link callApi}。 */
export type Settled<T> = Exclude<T, PendingOperationAccepted>;

/** 没有 params / query / body 的接口不需要传第二个参数。 */
export type InputArgs<E extends RouteDef> = keyof EndpointInput<E> extends never
	? []
	: [EndpointInput<E>];

/** 浏览器访问的完整路径（带 `/api` 前缀与查询参数）：下载链接用。 */
export function apiUrl<D extends DownloadDef>(def: D, ...[input]: InputArgs<D>): string {
	return apiClient.url(def, routeInput(input));
}

async function send<E extends EndpointDef>(
	def: E,
	input: EndpointInput<E> | undefined,
): Promise<EndpointResponse<E>> {
	const data = await apiClient.request(def, routeInput(input));
	if (import.meta.env.DEV) {
		// 按状态码分开两种响应（#496）：客户端认出的 202 按待批准操作的形状校验，别的按接口原来的响应校验。
		const schema: z.ZodType = isPendingOperation(data)
			? PendingOperationAccepted
			: def.approvable !== undefined
				? settledSchema(def.response as Parameters<typeof settledSchema>[0])
				: def.response;
		const parsed = schema.safeParse(data);
		if (!parsed.success) {
			throw new ApiError({
				status: 200,
				code: "contract_violation",
				message: `响应不符合接口契约（${def.method} ${def.path}）`,
				details: parsed.error.issues,
				method: def.method,
				path: apiClient.url(def, routeInput(input)).slice(API_BASE.length),
			});
		}
	}
	return data as EndpointResponse<E>;
}

/**
 * 契约接口的 TanStack Query 选项：query key 由 `queryKey(def, input)` 统一生成，
 * 同一接口、同一参数在各处共享缓存。额外选项（refetchInterval、enabled…）在调用处展开覆盖。
 */
export function apiQuery<E extends EndpointDef>(def: E, ...[input]: InputArgs<E>) {
	return queryOptions({
		queryKey: queryKey(def, input),
		queryFn: () => send(def, input),
	});
}

/**
 * 下载接口的文本内容作为查询（例如用户文档的 Markdown 原文，docsApi.page）。
 * 下载接口没有 query key 前缀，key 是 `["download", 路径模板, { params?, query? }]`。
 */
export function apiTextQuery<D extends DownloadDef>(def: D, ...[input]: InputArgs<D>) {
	const { params, query } = (input ?? {}) as { params?: unknown; query?: unknown };
	return queryOptions({
		queryKey: ["download", def.path, { params, query }] as const,
		queryFn: async () => (await apiClient.request(def, routeInput(input))).text(),
	});
}
