// 按名字放进请求路径的名字不能是 . 或 ..（#791）：签发 Agent 凭据、登记飞书机器人、设置项目密钥都拒绝，什么也没建出来。
// 客户端（连编码过的 %2E 也一样）会把路径里的 . 和 .. 规范化掉，这里用 node:http 把原样的路径发到控制面。
import { request } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

describe("名字不能是 . 或 ..", () => {
	let cp: TestControlPlane;
	beforeAll(async () => {
		cp = await startTestControlPlane();
	});
	afterAll(async () => {
		await cp.close();
	});

	/** 原样的路径（不经 URL 规范化），带测试用户的令牌。 */
	const raw = async (method: string, path: string, body: unknown) => {
		const { token } = await cp.users.user();
		const url = new URL(cp.httpUrl);
		return new Promise<{ status: number; text: string }>((resolve, reject) => {
			const req = request(
				{
					host: url.hostname,
					port: url.port,
					method,
					path,
					headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
				},
				(res) => {
					let text = "";
					res.on("data", (chunk: Buffer) => {
						text += chunk.toString();
					});
					res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
				},
			);
			req.on("error", reject);
			req.end(JSON.stringify(body));
		});
	};
	const json = (method: string, body: unknown) => ({
		method,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});

	it("Agent 凭据、飞书机器人、项目密钥：400，说明写明原因；之后列表里没有它", async () => {
		for (const dots of ["%2E", "%2E%2E", "%2e%2e"]) {
			const issued = await raw("POST", `/projects/default/agents/${dots}/credentials`, {});
			expect(issued.status, dots).toBe(400);
			expect(issued.text, dots).toContain("不能是 . 或 ..");
			const secret = await raw("PUT", `/projects/default/secrets/${dots}`, { value: "v" });
			expect(secret.status, dots).toBe(400);
			expect(secret.text, dots).toContain("不能是 . 或 ..");
		}
		for (const name of [".", ".."]) {
			const bot = await cp.fetch(
				"/projects/default/feishu-bots",
				json("POST", { name, webhook_url: "https://open.feishu.cn/open-apis/bot/v2/hook/x" }),
			);
			expect(bot.status, name).toBe(400);
			expect(await bot.text(), name).toContain("不能是 . 或 ..");
		}
		const bots = (await (await cp.fetch("/projects/default/feishu-bots")).json()) as {
			bots: { name: string }[];
		};
		expect(bots.bots.map((b) => b.name)).toEqual([]);
		const secrets = (await (await cp.fetch("/projects/default/secrets")).json()) as {
			secrets: { name: string }[];
		};
		expect(secrets.secrets).toEqual([]);
	});
});
