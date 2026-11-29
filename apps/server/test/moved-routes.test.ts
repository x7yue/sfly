// #488 搬走的旧路径（src/http/moved-routes.ts）：上一版的命令行和 API 客户端按旧路径请求时，回 404 `route_moved`，说明新路径
// 和怎么升级；没有路由的别的请求照旧是普通的 404 `not_found`。旧路径注册成主实例上真实的路由，命中与否就是路由器自己的结果：
// 发原始地址的用例用 node:http（fetch 会先整理路径，折叠点段）。契约的守卫只对清单里带标记的这几条开例外。
import { mkdir, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { httpContract } from "@sfly/schema";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { guardHttpContract } from "../src/http/contract-route.js";
import { MOVED_ROUTE_MARKER, MOVED_ROUTES, registerMovedRoutes } from "../src/http/moved-routes.js";
import { makeTempDir } from "./support/temp-dir.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const routes = new Set(httpContract.map((def) => `${def.method} ${def.path}`));
/** 旧路径填上参数：`:name` → `x`。 */
const concrete = (path: string) => path.replace(/:[A-Za-z_]+/g, "x");

interface ErrorBody {
	error: { code: string; message: string; details?: unknown };
}

/** 原样发一个请求（路径不经整理），返回状态码和解析后的响应体。 */
function raw(
	baseUrl: string,
	method: string,
	path: string,
	body?: { contentType: string; data: Buffer },
): Promise<{ status: number; body: ErrorBody | undefined }> {
	const url = new URL(baseUrl);
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				host: url.hostname,
				port: url.port,
				method,
				path,
				headers: body
					? { "content-type": body.contentType, "content-length": body.data.length }
					: {},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => {
					const text = Buffer.concat(chunks).toString("utf8");
					let parsed: ErrorBody | undefined;
					try {
						parsed = JSON.parse(text) as ErrorBody;
					} catch {
						parsed = undefined;
					}
					resolve({ status: res.statusCode ?? 0, body: parsed });
				});
			},
		);
		// 服务端在读完请求体之前就回应、关掉连接时，写到一半的请求体会报 EPIPE / ECONNRESET：响应已经拿到了，不算错。
		req.on("error", (error: NodeJS.ErrnoException) => {
			if (error.code !== "EPIPE" && error.code !== "ECONNRESET") reject(error);
		});
		if (body) req.write(body.data);
		req.end();
	});
}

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
});

describe("契约的守卫只对清单里带标记的路由开例外", () => {
	/** 装了守卫的空实例上注册一条路由并启动；返回启动失败的原因（成功是 undefined）。 */
	const startWith = async (register: (app: ReturnType<typeof Fastify>) => void) => {
		const app = Fastify({ logger: false });
		guardHttpContract(app, []);
		let failure: unknown;
		try {
			register(app);
			await app.ready();
		} catch (error) {
			failure = error;
		}
		await app.close().catch(() => {});
		return failure;
	};

	it("清单里的 18 条（和自动生成的 HEAD）带着标记：守卫放行", async () => {
		expect(await startWith((app) => registerMovedRoutes(app, "1.0.0"))).toBeUndefined();
	});

	it("清单之外的路由带了同样的标记：控制面起不来", async () => {
		const failure = await startWith((app) =>
			app.route({
				method: "GET",
				url: "/not-moved",
				config: { [MOVED_ROUTE_MARKER]: true },
				handler: async () => "x",
			}),
		);
		expect(String(failure)).toContain(
			"GET /not-moved 带着「已搬走」的标记，但不在搬走的旧路径清单里",
		);
	});

	it("清单里的路径换了方法、带着标记：同样起不来", async () => {
		const failure = await startWith((app) =>
			app.route({
				method: "PUT",
				url: "/orchestrations",
				config: { [MOVED_ROUTE_MARKER]: true },
				handler: async () => "x",
			}),
		);
		expect(String(failure)).toContain("PUT /orchestrations 带着「已搬走」的标记");
	});

	it("清单里的路径不带标记：照旧按契约的规则拒绝", async () => {
		const failure = await startWith((app) =>
			app.route({ method: "GET", url: "/agents", handler: async () => "x" }),
		);
		expect(String(failure)).toContain("不在 HTTP 契约里");
	});
});

describe("经 HTTP", () => {
	let cp: TestControlPlane;
	let webDir: string;
	beforeAll(async () => {
		// 带着前端：/agents 这些旧路径同时是控制台的页面地址，浏览器打开时要照旧是入口页。
		webDir = await makeTempDir("sfly-moved-web-");
		await mkdir(join(webDir, "assets"));
		await writeFile(join(webDir, "index.html"), "<!doctype html><div id=app></div>");
		cp = await startTestControlPlane({ webDir });
	});
	afterAll(async () => {
		await cp.close();
		await rm(webDir, { recursive: true, force: true });
	});

	for (const [method, path] of MOVED_ROUTES) {
		it(`${method} ${path}：404 route_moved，写着新路径和怎么升级`, async () => {
			// 上一版的命令行不带凭据；带不带凭据都一样（这些路由不做访问检查）。
			for (const credentials of ["omit", "include"] as const) {
				const res = await cp.fetch(concrete(path), {
					method,
					credentials,
					...(method === "GET"
						? {}
						: { headers: { "content-type": "application/json" }, body: "{}" }),
				});
				expect(res.status, credentials).toBe(404);
				const { error } = (await res.json()) as ErrorBody;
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

	it("带请求体的旧路径：在读请求体之前回应，超过请求体上限、内容类型不认的也拿到提示，不是 413、415", async () => {
		// 发布节点包（POST /packages）是上传：比默认的 1 MiB 请求体上限大的归档。
		const big = await raw(cp.httpUrl, "POST", "/packages", {
			contentType: "application/octet-stream",
			data: Buffer.alloc(3 * 1024 * 1024, 1),
		});
		expect(big.status).toBe(404);
		expect(big.body?.error.code).toBe("route_moved");
		const odd = await raw(cp.httpUrl, "PATCH", "/feishu-bots/x", {
			contentType: "text/x-unknown",
			data: Buffer.from("hello"),
		});
		expect(odd.status).toBe(404);
		expect(odd.body?.error.code).toBe("route_moved");
	});

	it("浏览器打开 /agents 这些页面地址：照旧是控制台的入口页（全局的入口页回退先于这些路由）", async () => {
		for (const path of ["/agents", "/runs", "/packages", "/feishu-bots", "/orchestrations"]) {
			const res = await cp.fetch(path, { headers: { accept: "text/html" }, credentials: "omit" });
			expect(res.status, path).toBe(200);
			expect(await res.text(), path).toContain("<div id=app>");
		}
	});

	it("原始地址：命中与否就是现在的路由器的结果（百分号编码解码后命中；点段、重复斜杠、末尾斜杠不命中）", async () => {
		for (const path of ["/%61gents", "/packages/p/versions/v/%61rchive"]) {
			const res = await raw(cp.httpUrl, "GET", path);
			expect(res.status, path).toBe(404);
			expect(res.body?.error.code, path).toBe("route_moved");
		}
		for (const path of [
			"/foo/../agents",
			"/agents/",
			"/agents///",
			"/packages/p/versions/v/archive//",
		]) {
			const res = await raw(cp.httpUrl, "GET", path);
			expect(res.status, path).toBe(404);
			expect(res.body?.error.code, path).toBe("not_found");
		}
	});

	it("从没有过的路径、旧路径换了方法：照旧是普通的 404 not_found", async () => {
		for (const [method, url] of [
			["GET", "/no-such-route"],
			["PUT", "/orchestrations"],
			["GET", "/orchestrations/x/y/z/w"],
		] as const) {
			const res = await cp.fetch(url, { method, credentials: "omit" });
			expect(res.status, `${method} ${url}`).toBe(404);
			const { error } = (await res.json()) as ErrorBody;
			expect(error.code, `${method} ${url}`).toBe("not_found");
			expect(error.message).toBe(`route ${method} ${url} not found`);
		}
	});

	it("新路径照常：GET /projects/default/agents 不受影响", async () => {
		const res = await cp.fetch("/projects/default/agents");
		expect(res.status).toBe(200);
	});
});
