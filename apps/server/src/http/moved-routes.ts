import Fastify, { type HTTPMethods } from "fastify";

/**
 * #488 把属于项目的接口搬到 `/projects/:project/…` 下之后，旧路径不再有路由。上一版（0.5.0）的命令行和 API 客户端还按旧路径请求，
 * 原来拿到的是没有任何说明的 404「route … not found」（最常用的 `sfly scenario list`、`run list`、`agent list`、`package list`
 * 都是）。这里列出被搬走的旧路径，没有路由的请求落到它们上时回 404 `route_moved`，说明写新路径和「命令行太旧，请升级」。
 *
 * 清单就是 v0.5.0 发布的路由清单里、在当前契约中只剩 `/projects/:project` 前缀写法的那些（方法 + 旧路径），一共 18 个；
 * 只认这些，不用通配，别的没有路由的请求照旧是普通的 404（`test/moved-routes.test.ts` 对着契约核对清单）。
 * #488 里还搬了几个 0.5.0 之后才加、没有发布过旧写法的接口（Agent 凭据、停用和启用），它们不在这里。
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

export interface MovedRoute {
	/** 新路径的写法，例如 `/projects/:project/orchestrations`。 */
	readonly template: string;
	/** 默认项目里对应的路径（旧路径的参数照填），例如 `/projects/default/packages/x`。 */
	readonly inDefault: string;
	readonly method: string;
}

export interface MovedRouteMatcher {
	/** 这个请求（方法 + 地址）在旧路由上会不会命中一个被搬走的旧路径；HEAD 按 GET 算。 */
	match(method: string, url: string): Promise<MovedRoute | undefined>;
	close(): Promise<void>;
}

/**
 * 判断「在旧路由上会不会命中」交给 Fastify 自己：单独起一个只登记这 18 个旧路径的 Fastify 实例（路由器的选项和控制面相同），
 * 没有路由的请求用 `inject` 问它一次。多个斜杠、末尾斜杠、百分号编码（`/%61gents` 解码后是 `/agents`）、空的参数、参数的长度上限都和
 * 旧路由的结果一样：旧路由上不命中的照旧是普通的 404，命中的才回 `route_moved`。只在没有路由的请求上问，正常的请求不经过它。
 */
export function createMovedRouteMatcher(routerOptions: {
	maxParamLength: number;
}): MovedRouteMatcher {
	const inner = Fastify({ logger: false, routerOptions });
	MOVED_ROUTES.forEach(([method, path], index) => {
		inner.route({
			method: method as HTTPMethods,
			url: path,
			handler: async (request) => ({ index, params: request.params }),
		});
	});
	// 不在这里等它就绪：第一次 `inject` 时 Fastify 自己等。
	return {
		async match(method, url) {
			const asked = method === "HEAD" ? "GET" : method;
			if (!MOVED_ROUTES.some(([routeMethod]) => routeMethod === asked)) return undefined;
			let res: Awaited<ReturnType<typeof inner.inject>>;
			try {
				res = await inner.inject({ method: asked as HTTPMethods, url });
			} catch {
				return undefined;
			}
			if (res.statusCode !== 200) return undefined;
			const { index, params } = res.json() as { index: number; params: Record<string, string> };
			const [routeMethod, template] = MOVED_ROUTES[index] ?? [];
			if (routeMethod === undefined || template === undefined) return undefined;
			const filled = template.replace(/:([A-Za-z_]+)/g, (_, name: string) =>
				encodeURIComponent(params[name] ?? ""),
			);
			return {
				method: routeMethod,
				template: `/projects/:project${template}`,
				inDefault: `/projects/default${filled}`,
			};
		},
		close: () => inner.close(),
	};
}

/** `route_moved` 的说明：新路径和怎么升级（`version` 是控制面的版本）。 */
export function movedRouteMessage(moved: MovedRoute, version: string): string {
	return (
		`这个接口已经搬到 ${moved.method} ${moved.template}（默认项目是 ${moved.inDefault}）。` +
		"发请求的命令行或 API 客户端太旧，请升级：重新运行 install.sh --dev，" +
		`或者在项目里 uv add --dev "sfly[cli]==${version}"；API 客户端升级到 ${version}`
	);
}
