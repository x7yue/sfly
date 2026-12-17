// 请求校验失败时的错误响应有上限（#1232）：issues 很多时只列出前几条、每条 message 截断，整个 message 与 details 的
// 序列化大小都有界；极深的嵌套请求体返回 400 而不是 500（校验前的 NUL 扫描用迭代、带深度上限）。
import { type EndpointDef, endpoint } from "@sfly/schema";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AccessGuard } from "../src/auth/access-guard.js";
import { installAccessGuard } from "../src/http/access.js";
import { contractRoute, MAX_REQUEST_NESTING_DEPTH } from "../src/http/contract-route.js";
import { boundList } from "../src/util/error-limits.js";
import { FakeAccessStore } from "./support/fake-access-store.js";
import { ManualClock } from "./support/manual-clock.js";

const MESSAGE_LIMIT = 2048;
const LIST_LIMIT = 10;
const DETAILS_SERIALIZED_LIMIT = 64 * 1024;

const apps: FastifyInstance[] = [];
afterEach(async () => {
	for (const app of apps.splice(0)) await app.close();
});

async function appWith(def: EndpointDef, handler: () => unknown = () => ({ ok: true })) {
	const app = Fastify({ bodyLimit: 2 * 1024 * 1024 });
	installAccessGuard(
		app,
		new AccessGuard({ store: new FakeAccessStore(), clock: new ManualClock() }),
	);
	contractRoute(app, def, async () => handler() as never);
	await app.ready();
	apps.push(app);
	return app;
}

const limitsRoute = (
	name: string,
	body: z.ZodType,
	extra: { requestError?: EndpointDef["requestError"] } = {},
): EndpointDef =>
	endpoint({
		method: "POST",
		path: `/test/${name}`,
		summary: "测试用的接口",
		effect: "write",
		resource: { kind: "system", target: "global" },
		client: false,
		key: ["test", name],
		body,
		...(extra.requestError ? { requestError: extra.requestError } : {}),
		response: z.object({ ok: z.boolean() }),
	});

const triggerLikeBody = z.strictObject({
	params: z.record(z.string(), z.unknown()).default({}),
	secret_refs: z.record(z.string(), z.string()).optional(),
});

const fill = (open: string, close: string, count: number, item: (i: number) => string) =>
	`${open}${Array.from({ length: count }, (_, i) => item(i)).join(",")}${close}`;

describe("契约校验失败的响应有上限（#1232）", () => {
	it("几万个 secret_refs 键类型不对：message ≤ 2 KB、details 只列前 10 条，写明总数和未列出的条数", async () => {
		const app = await appWith(limitsRoute("refs", triggerLikeBody));
		const payload = `{"params":{},"secret_refs":${fill("{", "}", 50_000, (i) => `"k${i}":0`)}}`;
		const res = await app.inject({
			method: "POST",
			url: "/test/refs",
			headers: { "content-type": "application/json" },
			payload,
		});
		expect(res.statusCode).toBe(400);
		const { error } = res.json() as {
			error: { code: string; message: string; details: unknown[] };
		};
		expect(error.code).toBe("invalid_request");
		expect(error.message.length).toBeLessThanOrEqual(MESSAGE_LIMIT);
		expect(error.message).toContain("50000");
		expect(error.message).toContain("还有 49990 条未列出");
		expect(Array.isArray(error.details)).toBe(true);
		expect(error.details.length).toBeLessThanOrEqual(LIST_LIMIT);
		// details 仍是 zod issues：字段、path 都在。
		expect(error.details[0]).toMatchObject({
			code: "invalid_type",
			path: ["body", "secret_refs", "k0"],
		});
		expect(JSON.stringify(error.details).length).toBeLessThan(DETAILS_SERIALIZED_LIMIT);
		expect(res.body.length).toBeLessThan(DETAILS_SERIALIZED_LIMIT);
	});

	it("顶层几万个未声明的键：那一条超长的 issue message 与 keys 数组都被截断，details 有界", async () => {
		const app = await appWith(limitsRoute("keys", triggerLikeBody));
		const payload = fill("{", "}", 50_000, (i) => `"k${i}":0`);
		const res = await app.inject({
			method: "POST",
			url: "/test/keys",
			headers: { "content-type": "application/json" },
			payload,
		});
		expect(res.statusCode).toBe(400);
		const { error } = res.json() as {
			error: {
				code: string;
				message: string;
				details: Array<{ keys?: string[]; message: string }>;
			};
		};
		expect(error.code).toBe("invalid_request");
		expect(error.message.length).toBeLessThanOrEqual(MESSAGE_LIMIT);
		expect(error.message).toContain("Unrecognized keys");
		expect(error.details.length).toBeLessThanOrEqual(LIST_LIMIT);
		expect(error.details[0]).toMatchObject({ code: "unrecognized_keys" });
		expect((error.details[0]?.keys ?? []).length).toBeLessThanOrEqual(LIST_LIMIT);
		expect(error.details[0]?.message.length).toBeLessThanOrEqual(500);
		expect(JSON.stringify(error.details).length).toBeLessThan(DETAILS_SERIALIZED_LIMIT);
		expect(res.body.length).toBeLessThan(DETAILS_SERIALIZED_LIMIT);
	});

	it("单条 issue 的 message 自身很长：message 与 details 里那条都被截断", async () => {
		const long = "x".repeat(100_000);
		const body = z.object({
			text: z.string().superRefine((_, ctx) => {
				ctx.addIssue({ code: "custom", message: long });
			}),
		});
		const app = await appWith(limitsRoute("long-message", body));
		const res = await app.inject({
			method: "POST",
			url: "/test/long-message",
			headers: { "content-type": "application/json" },
			payload: JSON.stringify({ text: "a" }),
		});
		expect(res.statusCode).toBe(400);
		const { error } = res.json() as {
			error: { code: string; message: string; details: Array<{ message: string }> };
		};
		expect(error.code).toBe("invalid_request");
		expect(error.message.length).toBeLessThanOrEqual(MESSAGE_LIMIT);
		expect(error.details).toHaveLength(1);
		expect(error.details[0]?.message.length).toBeLessThanOrEqual(500);
		expect(JSON.stringify(error.details).length).toBeLessThan(DETAILS_SERIALIZED_LIMIT);
	});

	it("requestError 给了 specific.message 的路径：同样截断 details，message 仍有界并写明总数", async () => {
		const app = await appWith(
			limitsRoute("specific", triggerLikeBody, {
				requestError: () => ({ code: "invalid_special", message: "特别的错误" }),
			}),
		);
		const payload = `{"params":{},"secret_refs":${fill("{", "}", 50_000, (i) => `"k${i}":0`)}}`;
		const res = await app.inject({
			method: "POST",
			url: "/test/specific",
			headers: { "content-type": "application/json" },
			payload,
		});
		expect(res.statusCode).toBe(400);
		const { error } = res.json() as {
			error: { code: string; message: string; details: unknown[] };
		};
		expect(error.code).toBe("invalid_special");
		expect(error.message).toContain("特别的错误");
		expect(error.message).toContain("50000");
		expect(error.message).toContain("还有 49990 条未列出");
		expect(error.message.length).toBeLessThanOrEqual(MESSAGE_LIMIT);
		expect(error.details.length).toBeLessThanOrEqual(LIST_LIMIT);
		expect(JSON.stringify(error.details).length).toBeLessThan(DETAILS_SERIALIZED_LIMIT);
	});

	it("requestError 的 specific.message 自身很长：截断到上限", async () => {
		const app = await appWith(
			limitsRoute("specific-long", triggerLikeBody, {
				requestError: () => ({ code: "invalid_special", message: "长".repeat(10_000) }),
			}),
		);
		const res = await app.inject({
			method: "POST",
			url: "/test/specific-long",
			headers: { "content-type": "application/json" },
			payload: JSON.stringify({ bad: 1 }),
		});
		expect(res.statusCode).toBe(400);
		const { error } = res.json() as { error: { message: string } };
		expect(error.message.length).toBeLessThanOrEqual(MESSAGE_LIMIT);
	});

	it("触发准入的问题列表（boundList）：几万条时 message 只拼前 10 条并写明总数，details 只留前 10 条", () => {
		const errors = Array.from({ length: 50_000 }, (_, i) => `unknown param: k${i}`);
		const list = boundList(errors, (error) => error);
		expect(list.message.length).toBeLessThanOrEqual(MESSAGE_LIMIT);
		expect(list.message).toContain("unknown param: k0");
		expect(list.message).toContain("共 50000 条，还有 49990 条未列出");
		expect(list.details).toHaveLength(LIST_LIMIT);
		expect(list.details[0]).toBe("unknown param: k0");
		expect(JSON.stringify(list.details).length).toBeLessThan(DETAILS_SERIALIZED_LIMIT);
		// 没超过上限的列表原样保留，不加后缀。
		const small = boundList(["a", "b"], (item) => item);
		expect(small.message).toBe("a; b");
		expect(small.details).toEqual(["a", "b"]);
	});

	it("极深的嵌套请求体返回 400 invalid_request（5000 层和 52 万层），正常请求照旧通过", async () => {
		const app = await appWith(
			limitsRoute("deep", z.object({ params: z.record(z.string(), z.unknown()) })),
		);
		const post = (payload: string) =>
			app.inject({
				method: "POST",
				url: "/test/deep",
				headers: { "content-type": "application/json" },
				payload,
			});
		for (const depth of [5_000, 520_000]) {
			const res = await post(`{"params":{"a":${"[".repeat(depth)}${"]".repeat(depth)}}}`);
			expect(res.statusCode, `${depth} 层`).toBe(400);
			const { error } = res.json() as { error: { code: string; message: string } };
			expect(error.code, `${depth} 层`).toBe("invalid_request");
			expect(error.message.length).toBeLessThanOrEqual(MESSAGE_LIMIT);
		}
		const ok = await post(`{"params":{"a":${"[".repeat(20)}${"]".repeat(20)}}}`);
		expect(ok.statusCode).toBe(200);
		// 上限的边界：body、params 两层之外再套的数组层数到 MAX_REQUEST_NESTING_DEPTH - 2 层（数组最深层 depth 上限 - 2）
		// 为止通过，再多一层（depth 上限 - 1）就是 400。
		const atLimit = await post(
			`{"params":{"a":${"[".repeat(MAX_REQUEST_NESTING_DEPTH - 2)}${"]".repeat(MAX_REQUEST_NESTING_DEPTH - 2)}}}`,
		);
		expect(atLimit.statusCode).toBe(200);
		const overLimit = await post(
			`{"params":{"a":${"[".repeat(MAX_REQUEST_NESTING_DEPTH - 1)}${"]".repeat(MAX_REQUEST_NESTING_DEPTH - 1)}}}`,
		);
		expect(overLimit.statusCode).toBe(400);
		expect((overLimit.json() as { error: { code: string } }).error.code).toBe("invalid_request");
	});

	it("深层嵌套里的 NUL 照常拦下：400 invalid_request", async () => {
		const app = await appWith(
			limitsRoute("deep-nul", z.object({ params: z.record(z.string(), z.unknown()) })),
		);
		const depth = 40;
		const payload = `{"params":{"a":${"[".repeat(depth)}"a\\u0000b"${"]".repeat(depth)}}}`;
		const res = await app.inject({
			method: "POST",
			url: "/test/deep-nul",
			headers: { "content-type": "application/json" },
			payload,
		});
		expect(res.statusCode).toBe(400);
		expect(res.json()).toMatchObject({ error: { code: "invalid_request" } });
	});
});
