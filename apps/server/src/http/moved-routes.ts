import type { FastifyInstance, HTTPMethods } from "fastify";
import { sendError } from "./errors.js";

/**
 * #488 把属于项目的接口搬到 `/projects/:project/…` 下之后，旧路径不再有路由。上一版（0.5.0）的命令行和 API 客户端还按旧路径请求，
 * 原来拿到的是没有任何说明的 404「route … not found」（最常用的 `sfly scenario list`、`run list`、`agent list`、`package list`
 * 都是）。这里把被搬走的旧路径注册成真实的路由，只回 404 `route_moved`，说明写新路径和「命令行太旧，请升级」。
 *
 * 清单就是 v0.5.0 发布的路由清单里、在当前契约中只剩 `/projects/:project` 前缀写法的那些（方法 + 旧路径），一共 18 个
 * （`test/moved-routes.test.ts` 对着契约核对）。#488 里还搬了几个 0.5.0 之后才加、没有发布过旧写法的接口（Agent 凭据、停用和启用），
 * 它们不在这里。**0.5.0 不再是支持的最低版本时（#436：上一个 Release）删掉这份清单和这些路由。**
 */
export const MOVED_ROUTES: readonly (readonly [method: string, path: string])[] = [
	["GET", "/agents"],
	["POST", "/agents/:name/update-now"],
	["GET", "/packages"],
	["POST", "/packages"],
	["GET", "/packages/:name"],
	["GET", "/packages/:name/versions/:version"],
	["GET", "/packages/:name/versions/:version/nodes/:node"],
	["GET", "/packages/:name/versions/:version/archive"],
	["GET", "/orchestrations"],
	["POST", "/orchestrations"],
	["GET", "/runs"],
	["GET", "/dashboard"],
	["GET", "/feishu-bots"],
	["POST", "/feishu-bots"],
	["PATCH", "/feishu-bots/:name"],
	["DELETE", "/feishu-bots/:name"],
	["GET", "/feishu-bots/:name/references"],
	["POST", "/feishu-bots/:name/test"],
];

/** 搬走的旧路径的路由带的标记（`route.config`）：契约的守卫只对清单里、带着它的路由开例外（`contract-route.ts`）。 */
export const MOVED_ROUTE_MARKER = "sflyMovedRoute";

/** 清单里有没有这个「方法 + 路径」（路径是注册时的模板）；HEAD 按 GET 算（Fastify 为 GET 自动生成的那条）。 */
export function isMovedRoute(method: string, path: string): boolean {
	const asked = method === "HEAD" ? "GET" : method;
	return MOVED_ROUTES.some(([m, p]) => m === asked && p === path);
}

/**
 * 把清单里的旧路径注册成路由：命中与否就是这个实例的路由器的结果，没有第二份判断。畸形或不常规的地址（点段、重复斜杠、末尾斜杠、
 * 编码写法、超长参数）得到 `route_moved` 还是普通的 404，以现在的路由器对这 18 个模板的结果为准，不和 0.5.0 的路由器比：两种都是
 * 404，差别只是一句提示，旧客户端也不发这样的地址。已知的一条差异：101 到 128 个字符的参数，0.5.0 是 414（默认上限 100），现在是
 * `route_moved`（上限 128）。
 *
 * - **回应在路由自己的 `onRequest` 里**，先于读请求体：旧命令行的上传（发布节点包）不会先拿到 413 或 415，看不到提示。
 * - **不做访问检查**：它们什么都不读、不查资源，提示里只有路由模板、请求方自己的路径参数和控制面的版本号；带不带凭据都一样。
 *   访问检查在 `contractRoute` 的包装里，不是全局钩子，所以也不会先回 401。
 * - 全局的 `onRequest`（入口页回退、跨域）先于路由自己的钩子：浏览器打开 `/agents` 这些页面地址照旧是入口页。
 */
export function registerMovedRoutes(app: FastifyInstance, version: string): void {
	for (const [method, path] of MOVED_ROUTES) {
		app.route({
			method: method as HTTPMethods,
			url: path,
			config: { [MOVED_ROUTE_MARKER]: true },
			onRequest: async (request, reply) => {
				const params = request.params as Record<string, string>;
				const filled = path.replace(/:([A-Za-z_]+)/g, (_, name: string) =>
					encodeURIComponent(params[name] ?? ""),
				);
				const template = `/projects/:project${path}`;
				return sendError(
					reply,
					404,
					"route_moved",
					movedRouteMessage({ method, template, inDefault: `/projects/default${filled}` }, version),
					{ method, path: template },
				);
			},
			// 走不到这里：onRequest 已经回应。
			handler: async () => undefined,
		});
	}
}

/** `route_moved` 的说明：新路径和怎么升级（`version` 是控制面的版本）。 */
export function movedRouteMessage(
	moved: { method: string; template: string; inDefault: string },
	version: string,
): string {
	return (
		`这个接口已经搬到 ${moved.method} ${moved.template}（默认项目是 ${moved.inDefault}）。` +
		"发请求的命令行或 API 客户端太旧，请升级：重新运行 install.sh --dev，" +
		`或者在项目里 uv add --dev "sfly[cli]==${version}"；API 客户端升级到 ${version}`
	);
}
