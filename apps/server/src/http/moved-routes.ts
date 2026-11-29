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

/** 这个请求（方法 + 不带查询参数的路径）是不是落在一个被搬走的旧路径上；HEAD 按 GET 算。 */
export function movedRoute(method: string, url: string): MovedRoute | undefined {
	const path = url.split("?")[0] ?? "";
	const segments = path.replace(/\/+$/, "").split("/").slice(1);
	const asked = method === "HEAD" ? "GET" : method;
	for (const [routeMethod, template] of MOVED_ROUTES) {
		if (routeMethod !== asked) continue;
		const parts = template.split("/").slice(1);
		if (parts.length !== segments.length) continue;
		const matches = parts.every((part, i) => {
			const given = segments[i] ?? "";
			return part.startsWith(":") ? given !== "" : part === given;
		});
		if (matches) {
			return {
				method: routeMethod,
				template: `/projects/:project${template}`,
				inDefault: `/projects/default/${segments.join("/")}`,
			};
		}
	}
	return undefined;
}

/** `route_moved` 的说明：新路径和怎么升级（`version` 是控制面的版本）。 */
export function movedRouteMessage(moved: MovedRoute, version: string): string {
	return (
		`这个接口已经搬到 ${moved.method} ${moved.template}（默认项目是 ${moved.inDefault}）。` +
		"发请求的命令行或 API 客户端太旧，请升级：重新运行 install.sh --dev，" +
		`或者在项目里 uv add --dev "sfly[cli]==${version}"；API 客户端升级到 ${version}`
	);
}
