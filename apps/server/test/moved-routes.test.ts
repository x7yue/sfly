// #488 搬走的旧路径（src/http/moved-routes.ts）：上一版的命令行和 API 客户端按旧路径请求时，回 404 `route_moved`，说明新路径
// 和怎么升级；没有路由的别的请求照旧是普通的 404 `not_found`。
import { httpContract } from "@sfly/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { MAX_PATH_PARAM_LENGTH } from "../src/http/api.js";
import { createMovedRouteMatcher, MOVED_ROUTES } from "../src/http/moved-routes.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const routes = new Set(httpContract.map((def) => `${def.method} ${def.path}`));
/** 旧路径填上参数：`:name` → `x`。 */
const concrete = (path: string) => path.replace(/:[A-Za-z_]+/g, "x");

describe("搬走的旧路径的清单", () => {
	it("每一个都只剩 /projects/:project 下的写法：旧路径没有路由，新路径在契约里", () => {
		expect(MOVED_ROUTES).toHaveLength(18);
		for (const [method, path] of MOVED_ROUTES) {
			expect(routes.has(`${method} ${path}`), `${method} ${path} 还有路由`).toBe(false);
			expect(routes.has(`${method} /projects/:project${path}`), `${method} ${path} 的新写法`).toBe(
				true,
			);
		}
	});

	it("会不会命中按旧路由的结果算：查询参数不影响，HEAD 按 GET 算，百分号编码解码之后比，参数为空也命中，多斜杠和末尾斜杠不算", async () => {
		const matcher = createMovedRouteMatcher({ maxParamLength: MAX_PATH_PARAM_LENGTH });
		try {
			expect((await matcher.match("GET", "/orchestrations?search=x"))?.template).toBe(
				"/projects/:project/orchestrations",
			);
			expect((await matcher.match("HEAD", "/agents"))?.template).toBe("/projects/:project/agents");
			expect(await matcher.match("GET", "/packages/sfly-stub/versions/0.1.0")).toEqual({
				method: "GET",
				template: "/projects/:project/packages/:name/versions/:version",
				inDefault: "/projects/default/packages/sfly-stub/versions/0.1.0",
			});
			// 参数为空：Fastify 的路由器照样命中（旧路由上 :name 是空字符串），所以也是搬走的旧路径。
			expect((await matcher.match("GET", "/packages//versions/1"))?.inDefault).toBe(
				"/projects/default/packages//versions/1",
			);
			// 百分号编码：旧路由解码之后命中（/%61gents 就是 /agents）。
			expect((await matcher.match("GET", "/%61gents"))?.template).toBe("/projects/:project/agents");
			expect((await matcher.match("GET", "/packages/p/versions/v/%61rchive"))?.template).toBe(
				"/projects/:project/packages/:name/versions/:version/archive",
			);
			for (const [method, url] of [
				["PUT", "/orchestrations"],
				["GET", "/orchestration"],
				["GET", "/packages/x/versions/1/extra"],
				["GET", "/no-such-route"],
				["DELETE", "/agents"],
				// 多斜杠、末尾斜杠：旧路由上不命中。
				["GET", "/agents/"],
				["GET", "/agents///"],
				["GET", "/packages/p/versions/v/archive//"],
			] as const) {
				expect(await matcher.match(method, url), `${method} ${url}`).toBeUndefined();
			}
		} finally {
			await matcher.close();
		}
	});
});

describe("经 HTTP", () => {
	let cp: TestControlPlane;
	beforeAll(async () => {
		cp = await startTestControlPlane();
	});
	afterAll(async () => {
		await cp.close();
	});

	for (const [method, path] of MOVED_ROUTES) {
		it(`${method} ${path}：404 route_moved，写着新路径和怎么升级`, async () => {
			// 上一版的命令行不带凭据；带不带凭据都一样（没有路由，不走访问检查）。
			for (const credentials of ["omit", "include"] as const) {
				const res = await cp.fetch(concrete(path), {
					method,
					credentials,
					...(method === "GET"
						? {}
						: { headers: { "content-type": "application/json" }, body: "{}" }),
				});
				expect(res.status, credentials).toBe(404);
				const { error } = (await res.json()) as {
					error: { code: string; message: string; details: { method: string; path: string } };
				};
				expect(error.code).toBe("route_moved");
				expect(error.details).toEqual({ method, path: `/projects/:project${path}` });
				expect(error.message).toContain(`${method} /projects/:project${path}`);
				expect(error.message).toContain(`/projects/default${concrete(path)}`);
				expect(error.message).toContain("太旧，请升级");
				expect(error.message).toContain(`sfly[cli]==${packageJson.version}`);
			}
		});
	}

	it("GET 的旧路径用 HEAD 请求也是 404", async () => {
		const res = await cp.fetch("/orchestrations", { method: "HEAD", credentials: "omit" });
		expect(res.status).toBe(404);
	});

	it("百分号编码的旧路径：旧路由解码之后命中，也是 route_moved", async () => {
		for (const [url, path] of [
			["/%61gents", "/agents"],
			["/packages/p/versions/v/%61rchive", "/packages/:name/versions/:version/archive"],
		] as const) {
			const res = await cp.fetch(url, { credentials: "omit" });
			expect(res.status, url).toBe(404);
			const { error } = (await res.json()) as { error: { code: string; details: unknown } };
			expect(error.code, url).toBe("route_moved");
			expect(error.details).toEqual({ method: "GET", path: `/projects/:project${path}` });
		}
	});

	it("从没有过的路径、旧路径换了方法、多斜杠和末尾斜杠：照旧是普通的 404 not_found", async () => {
		for (const [method, url] of [
			["GET", "/no-such-route"],
			["PUT", "/orchestrations"],
			["GET", "/orchestrations/x/y/z/w"],
			["GET", "/agents/"],
			["GET", "/agents///"],
			["GET", "/packages/p/versions/v/archive//"],
		] as const) {
			const res = await cp.fetch(url, { method, credentials: "omit" });
			expect(res.status, `${method} ${url}`).toBe(404);
			const { error } = (await res.json()) as { error: { code: string; message: string } };
			expect(error.code, `${method} ${url}`).toBe("not_found");
			expect(error.message).toBe(`route ${method} ${url} not found`);
		}
	});
});
