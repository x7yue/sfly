import {
	checkRouteDeclarations,
	DECLARATION_RULES,
	type DeclarationRules,
	type DownloadDef,
	type EndpointDef,
	type EndpointRequest,
	type EndpointResponse,
	type RouteDef,
	type StreamDef,
	type StreamEvents,
} from "@sfly/schema";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";
import { checkAccessRules } from "../auth/access-rules.js";
import type { Sse } from "../sse/sse.js";
import { boundDetailsValue, boundErrorMessage, ERROR_LIST_LIMIT } from "../util/error-limits.js";
import { accessGuardOf, isSecureRequest } from "./access.js";
import { sendError } from "./errors.js";
import { isMovedRoute, MOVED_ROUTE_MARKER } from "./moved-routes.js";

declare module "fastify" {
	interface FastifyContextConfig {
		/**
		 * 这条路由是经 `register`（`contractRoute`、`contractStream`、`contractDownload`）注册的：访问检查装在那里。
		 * 启动守卫（`guardHttpContract`）要求每条路由都有它，手写的 `app.get(契约里的路径, …)` 会绕过访问检查，启动就失败。
		 */
		sflyContractRoute?: true;
		/** #488 搬走的旧路径（`moved-routes.ts`）：守卫只对清单里带着它的路由开例外。 */
		sflyMovedRoute?: true;
	}
}

/**
 * 按 @sfly/schema 的契约注册路由（ADR 0007，约定见 packages/schema/src/http/contract.ts）：
 * 先用契约校验路径参数、查询参数与请求体（失败返回 400，默认错误码 `invalid_request`，契约可以用
 * `requestError` 换成更具体的错误码；details 为 zod issues，path 以 params / query / body 开头；
 * issues 很多时只列前 ERROR_LIST_LIMIT 条、超长字段截断，message 与 details 的大小都有上限，#1232），
 * handler 拿到解析后的值。
 *
 * 访问检查（ADR 0029「一处检查」）也在这里，在读请求体之前、校验请求之前、进处理函数之前：解析凭据、按接口的声明得出项目、查归属和范围
 * （src/auth/access-guard.ts，事件流、下载、Fastify 为 GET 自动生成的 HEAD 路由都经过同一处）。拒绝时直接回复 401、403 或 404，
 * 通过时把身份放在 `request.access`，处理函数用它记下是谁做的，不再自己读请求头。
 *
 * NUL（`\u0000`）存不进 PostgreSQL 的文本，数据库会直接报错，所以在进 handler 之前统一拦下：
 * 路径参数含 NUL，说明这个标识不指向任何东西，返回 404 `not_found`；查询参数与 JSON 请求体
 * （迭代遍历普通对象和数组，上传的字节流不检查）里含 NUL 的字符串，返回 400 `invalid_request`；
 * 容器嵌套超过 MAX_REQUEST_NESTING_DEPTH 层的请求体也是 400 `invalid_request`（不进 zod 校验）。
 *
 * - {@link contractRoute}：JSON 接口，handler 的返回值在类型上受响应 schema 约束（运行时不再解析，
 *   响应与契约一致由测试用契约解析来保证）；也可以直接返回 `reply`（sendError 的结果、201 状态码）。
 * - {@link contractStream}：SSE，`open` 打开的流只能发送契约里声明的事件。
 * - {@link contractDownload}：返回字节流的下载。
 *
 * {@link guardHttpContract} 保证控制面注册的路由与契约一一对应（启动时检查）。
 *
 *   contractRoute(app, packagesApi.get, async ({ params }, reply) =>
 *     (await packages.get(params.name)) ?? sendError(reply, 404, "not_found", "..."));
 */
export function contractRoute<E extends EndpointDef>(
	app: FastifyInstance,
	def: E,
	handler: (
		request: EndpointRequest<E>,
		reply: FastifyReply,
		raw: FastifyRequest,
	) => Promise<z.input<E["response"]> | EndpointResponse<E> | FastifyReply>,
): void {
	register(app, def, handler);
}

/** SSE 流上的类型化发送：事件名与 data 都受契约约束。 */
export interface ContractStream<S extends StreamDef> {
	send<K extends keyof StreamEvents<S> & string>(
		event: K,
		data: z.input<S["events"][K]>,
		id?: string | number,
	): void;
	/** 由服务端结束这条流。 */
	close(): void;
	readonly closed: boolean;
	/** 浏览器重连时带上的最后一条消息 ID（`Last-Event-ID` 请求头）。 */
	readonly lastEventId: string | undefined;
	/** 写出去的数据还没被对端读走时，等它读走（见 `SseStream.drained`）。 */
	drained(): Promise<void>;
}

/**
 * SSE 路由：校验请求后由 handler 决定是否 `open`（例如先确认运行存在，否则 sendError 返回 404）。
 * setup 的约定与 Sse#open 相同：订阅数据源，返回的清理函数在流结束时调用。
 */
export function contractStream<S extends StreamDef>(
	app: FastifyInstance,
	sse: Sse,
	def: S,
	handler: (
		request: EndpointRequest<S>,
		open: (setup: (stream: ContractStream<S>) => (() => void) | undefined) => void,
		reply: FastifyReply,
		raw: FastifyRequest,
	) => Promise<FastifyReply | undefined>,
): void {
	register(app, def, (request, reply, raw) =>
		handler(
			request,
			(setup) =>
				sse.open(raw, reply, (stream) =>
					setup({
						send: (event, data, id) => stream.send({ event, data, id }),
						close: () => stream.close(),
						get closed() {
							return stream.closed;
						},
						get lastEventId() {
							return stream.lastEventId;
						},
						drained: () => stream.drained(),
					}),
				),
			reply,
			raw,
		),
	);
}

/** 下载路由：handler 用 reply 发送字节流（或 sendError）。 */
export function contractDownload<D extends DownloadDef>(
	app: FastifyInstance,
	def: D,
	handler: (
		request: EndpointRequest<D>,
		reply: FastifyReply,
		raw: FastifyRequest,
	) => Promise<FastifyReply>,
): void {
	register(app, def, handler);
}

const oneHeader = (value: string | string[] | undefined): string | undefined =>
	Array.isArray(value) ? value[0] : value;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object") return false;
	const proto = Object.getPrototypeOf(value);
	// Fastify 的 params / query 是原型为 null 或 Empty 的字典（普通对象的原型也满足：它的原型是 null）。
	return proto === null || Object.getPrototypeOf(proto) === null;
}

/**
 * 请求 JSON 的嵌套层数上限（#1232）：超过就返回 400 `invalid_request`，不进 zod 校验。
 * 52 万层嵌套数组的合法 JSON 能让递归的扫描/校验把调用栈撑爆（RangeError → 500），所以校验前的扫描改成迭代，
 * 并在这里设一个上限。场景文档可以有很深的嵌套输入值（既有用例的 free 输入值 2500 层，加上信封；
 * 见 test/large-scenario-document.test.ts），上限要明显高于它；4096 层在保存、严格保存、检查、预检和触发的
 * 真实路径上 zod、JSON.stringify 和 jsonb 都实测可用，仍远低于会让它们爆栈的深度。
 */
export const MAX_REQUEST_NESTING_DEPTH = 4096;

type RequestScan = "ok" | "nul" | "too_deep";

/**
 * 迭代扫描请求里的字符串与嵌套深度：遇到含 NUL 的字符串返回 `nul`，容器嵌套超过
 * {@link MAX_REQUEST_NESTING_DEPTH} 层返回 `too_deep`。不用递归，极深嵌套也不会爆栈。
 */
function scanRequestValue(root: unknown): RequestScan {
	const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }];
	for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
		const { value, depth } = top;
		if (typeof value === "string") {
			if (value.includes("\u0000")) return "nul";
			continue;
		}
		const isArray = Array.isArray(value);
		if (!isArray && !isPlainObject(value)) continue;
		if (depth >= MAX_REQUEST_NESTING_DEPTH) return "too_deep";
		const children: unknown[] = isArray ? value : Object.values(value);
		for (let i = children.length - 1; i >= 0; i--) {
			stack.push({ value: children[i], depth: depth + 1 });
		}
	}
	return "ok";
}

function register<D extends RouteDef>(
	app: FastifyInstance,
	def: D,
	handler: (request: EndpointRequest<D>, reply: FastifyReply, raw: FastifyRequest) => unknown,
): void {
	const guard = accessGuardOf(app);
	app.route({
		method: def.method,
		url: def.path,
		config: { sflyContractRoute: true },
		// 访问检查在 onRequest：先于请求体的解析（发布节点包要把整个归档读进内存），先于校验和处理函数。
		onRequest: async (req, reply) => {
			const verdict = await guard.check({
				route: def,
				params: req.params as Record<string, string | undefined>,
				query: req.query as Record<string, unknown>,
				authorization: req.headers.authorization,
				cookie: req.headers.cookie,
				fetchSite: oneHeader(req.headers["sec-fetch-site"]),
				fetchMode: oneHeader(req.headers["sec-fetch-mode"]),
				fetchDest: oneHeader(req.headers["sec-fetch-dest"]),
				origin: oneHeader(req.headers.origin),
				host: oneHeader(req.headers.host),
				secure: isSecureRequest(req, app.publicHttps),
			});
			// 登录续期，或者失效的登录 Cookie 让浏览器删掉：拒绝的响应也带。
			if (verdict.setCookie !== undefined) reply.header("set-cookie", verdict.setCookie);
			if (!verdict.ok) {
				// 请求体没有读：排空它，否则客户端还在发、连接挂着。
				req.raw.resume();
				return sendError(reply, verdict.status, verdict.code, verdict.message);
			}
			req.access = verdict.access;
			return undefined;
		},
		// 平台管理员的写记录先于处理函数写下，响应发出之后回填状态码；回填失败只记日志（响应已经发出）。
		onResponse: async (req, reply) => {
			const id = req.access?.adminActionId;
			if (id == null) return;
			try {
				await guard.finishAdminWrite(id, reply.statusCode, req.access?.adminDone);
			} catch (error) {
				req.log.error(error, "回填平台管理员写记录的状态码失败");
			}
		},
		handler: async (req, reply) => {
			if (scanRequestValue(req.params) === "nul") {
				return sendError(reply, 404, "not_found", "路径参数含 NUL 字符，没有对应的资源");
			}
			for (const value of [req.query, req.body]) {
				const scan = scanRequestValue(value);
				if (scan === "nul") {
					return sendError(
						reply,
						400,
						"invalid_request",
						"请求里的字符串不能含 NUL 字符（\\u0000）",
					);
				}
				if (scan === "too_deep") {
					return sendError(
						reply,
						400,
						"invalid_request",
						`请求里的 JSON 嵌套超过 ${MAX_REQUEST_NESTING_DEPTH} 层`,
					);
				}
			}
			const issues: z.core.$ZodIssue[] = [];
			const parsePart = (part: "params" | "query" | "body", value: unknown) => {
				const schema = (def as { [K in typeof part]?: z.ZodType })[part];
				if (!schema) return undefined;
				const parsed = schema.safeParse(value);
				if (parsed.success) return parsed.data;
				issues.push(...parsed.error.issues.map((i) => ({ ...i, path: [part, ...i.path] })));
				return undefined;
			};
			const request = {
				params: parsePart("params", req.params),
				query: parsePart("query", req.query),
				body: parsePart("body", req.body),
			} as EndpointRequest<D>;
			if (issues.length > 0) {
				const specific = def.requestError?.({
					params: req.params,
					query: req.query,
					body: req.body,
				});
				// 只截断输出（#1232）：issues 很多时只取前 ERROR_LIST_LIMIT 条，每条先过一遍有界副本（超长的 message、
				// path、keys 等字段被截断），message 用截断后的这些条目拼，并写明总数和未列出的条数。
				const shown = issues
					.slice(0, ERROR_LIST_LIMIT)
					.map((issue) => boundDetailsValue(issue) as z.core.$ZodIssue);
				const summary = shown.map((i) => `${i.path.join(".")}: ${i.message}`).join("；");
				return sendError(
					reply,
					400,
					specific?.code ?? "invalid_request",
					boundErrorMessage(
						specific?.message ?? `请求不符合接口契约：${summary}`,
						issues.length,
						shown.length,
					),
					shown,
				);
			}
			return handler(request, reply, req);
		},
	});
}

const routeKey = (method: string, path: string) => `${method} ${path}`;

/**
 * 控制面注册的路由与契约一一对应（约定 7）：注册不在契约里的路由立即抛错；
 * 契约里有、却没有注册的接口在 `ready()`（listen 之前）时报错。必须在注册任何路由之前调用。
 * Fastify 为 GET 自动生成的 HEAD 路由不计入。
 *
 * 契约本身也在这里检查：每个接口的声明（`summary`、`effect`、`resource`…，`checkRouteDeclarations`）站得住，访问检查认得出
 * 每个接口的项目从哪里得出（`checkAccessRules`）。缺声明、写错的接口让控制面起不来，不会悄悄成为没有检查的接口。
 */
export function guardHttpContract(
	app: FastifyInstance,
	contract: readonly RouteDef[],
	rules: DeclarationRules = DECLARATION_RULES,
): void {
	const problems = [...checkRouteDeclarations(contract, rules), ...checkAccessRules(contract)];
	if (problems.length > 0) {
		throw new Error(`HTTP 契约的声明有问题，控制面不启动：\n${problems.join("\n")}`);
	}
	const expected = new Set(contract.map((def) => routeKey(def.method, def.path)));
	const registered = new Set<string>();
	app.addHook("onRoute", (route) => {
		// 写明的窄例外：#488 搬走的旧路径（`moved-routes.ts`），只认清单里的「方法 + 路径」并且带着「已搬走」的标记，
		// 自动生成的 HEAD 也要带（它带着 GET 的配置）。它们不在契约里、不做访问检查：什么都不读、不查资源，只回 404 route_moved。
		// 清单之外的路由带了这个标记也照旧拒绝（`test/moved-routes.test.ts`）。
		if (route.config?.[MOVED_ROUTE_MARKER] === true) {
			for (const method of [route.method].flat()) {
				if (!isMovedRoute(method, route.url)) {
					throw new Error(
						`路由 ${routeKey(method, route.url)} 带着「已搬走」的标记，但不在搬走的旧路径清单里（src/http/moved-routes.ts）`,
					);
				}
			}
			return;
		}
		for (const method of [route.method].flat()) {
			// HEAD 也要求标记：Fastify 为 GET 自动生成的 HEAD 路由带着 GET 的配置（有标记）；手写的 HEAD 没有。
			// 不能一律跳过：先于契约里的 GET 注册的手写 HEAD 会顶掉自动生成的那个，那样 HEAD 请求没有访问检查。
			if (method === "HEAD") {
				if (route.config?.sflyContractRoute !== true) {
					throw new Error(
						`路由 HEAD ${route.url} 不是经 contractRoute、contractStream 或 contractDownload 注册的：它没有访问检查（src/http/contract-route.ts）`,
					);
				}
				continue;
			}
			const key = routeKey(method, route.url);
			if (!expected.has(key)) {
				throw new Error(`路由 ${key} 不在 HTTP 契约里（packages/schema/src/http）`);
			}
			// 契约里的路径也要经 register 注册：手写的路由没有访问检查，只有跨项目测试拦得住，启动不报错就是漏洞。
			if (route.config?.sflyContractRoute !== true) {
				throw new Error(
					`路由 ${key} 不是经 contractRoute、contractStream 或 contractDownload 注册的：它没有访问检查（src/http/contract-route.ts）`,
				);
			}
			registered.add(key);
		}
	});
	app.addHook("onReady", async () => {
		const missing = [...expected].filter((key) => !registered.has(key));
		if (missing.length > 0) {
			throw new Error(`HTTP 契约里的接口没有注册路由：${missing.join("、")}`);
		}
	});
}
