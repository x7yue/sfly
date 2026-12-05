import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertTaskCredential, newTaskToken } from "../src/agents/task-credentials.js";
import { hashCredential } from "../src/auth/credential-hash.js";
import { openDatabase } from "../src/db/database.js";
import { maxWireBody } from "../src/engine/assign-size.js";
import type { DispatchHooks } from "../src/engine/dispatch-hooks.js";
import { ApiClient } from "./support/api-client.js";
import { queryRows, REF_P, sinkDocument, taskRows } from "./support/assign-size-fixture.js";
import { captureOutput } from "./support/capture-output.js";
import { bearer } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const MESSAGE_LIMIT = 100_000;
const document = sinkDocument([REF_P, REF_P, REF_P, REF_P]);
/**
 * 大任务的参数长度：四个输入序列化之后比一条消息能装的输入少 50 字节左右（过得了序列化之前的检查），
 * 再加上消息里别的字段（地址、编号、令牌……）就超过上限：只有精确编码这一道能拦住它。
 */
const BIG_P = Math.floor((maxWireBody(MESSAGE_LIMIT) - 83 - 50) / 4);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

class EncodeFailure extends Error {
	override name = "EncodeFailure";
}

/** 令牌的各种形式：原值、base64、URL 编码、十六进制、去掉前缀、库里存的哈希。 */
const forms = (token: string): string[] => [
	token,
	Buffer.from(token).toString("base64"),
	Buffer.from(token).toString("base64url"),
	encodeURIComponent(token),
	Buffer.from(token).toString("hex"),
	token.slice(9),
	token.slice(-20),
	sha(token),
	hashCredential(token),
];

describe("派发消息超限（精确检查）：库里没有这次尝试的任何输入和令牌", () => {
	let clock: ManualClock;
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	let tokens: string[];
	let output: ReturnType<typeof captureOutput>;
	let hookLogs: string[];

	const start = async (hooks: DispatchHooks) => {
		tokens = [];
		hookLogs = [];
		output = captureOutput();
		clock = new ManualClock();
		cp = await startTestControlPlane({
			clock,
			logger: true,
			dispatchHooks: {
				limits: { messageBytes: MESSAGE_LIMIT },
				log: (message) => hookLogs.push(message),
				newTaskToken: () => {
					const token = newTaskToken();
					tokens.push(token);
					return token;
				},
				...hooks,
			},
		});
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
	};

	const fixture = async () => {
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 }, { preparing: true });
		const scenario = await api.orchestrationWith(document);
		const big = await api.triggerOk(scenario, { p: "a".repeat(BIG_P), q: "q" });
		const small = await api.triggerOk(scenario, { p: "x", q: "q" });
		await agent.ready();
		return { big, small };
	};

	afterEach(async () => {
		await agent?.disconnect();
		await cp?.close();
		output?.restore();
	});

	const download = (taskId: string, token: string) =>
		cp.fetch(`/tasks/${taskId}/artifacts/x`, { headers: bearer(token) });

	/** 运行的实时事件流里的第一批事件（连上时先发一条完整的运行视图）。 */
	const eventsText = async (runId: string): Promise<string> => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 1500);
		let text = "";
		try {
			const res = await cp.fetch(`/runs/${runId}/events`, { signal: controller.signal });
			const reader = res.body?.getReader();
			const decoder = new TextDecoder();
			while (reader && !text.includes("event: run")) {
				const { value, done } = await reader.read();
				if (done) break;
				text += decoder.decode(value);
			}
			await reader?.cancel();
		} catch {
			// 超时中止：已经读到的就是这一批。
		} finally {
			clearTimeout(timer);
		}
		return text;
	};

	/** 失败之后任何能读到的地方：库里的任务行、运行视图、输入输出、事件流、日志、事务错误日志、诊断。 */
	const everything = async (runId: string, taskId: string): Promise<string> =>
		JSON.stringify([
			await queryRows(cp.database.url, "select * from tasks where id = $1", [taskId]),
			await api.run(runId),
			await api.node(runId, "sink"),
			await api.getJson(`/tasks/${taskId}/io`),
			await eventsText(runId),
			hookLogs,
			output.lines(),
		]);

	const lossy = forms;

	describe("精确检查拒绝", () => {
		beforeEach(() =>
			start({ wireBytes: () => ({ overflow: false, bytes: 10, lowerBound: 10, scannedUnits: 0 }) }),
		);

		it("任务失败为 config_error，没有输入、没有令牌行，令牌不外带，同批别的任务照常派发", async () => {
			const { big, small } = await fixture();
			const assigned = await agent.nextAssign();
			expect(assigned.runId).toBe(small);
			await agent.expectNoAssign();
			const node = await api.node(big, "sink");
			expect(node.status).toBe("failed");
			expect(node.error?.kind).toBe("config_error");
			expect(node.error?.message).toContain(`${MESSAGE_LIMIT}`);
			expect(node.attempts).toHaveLength(1);
			expect(node.attempts[0]?.inputs).toBeNull();
			expect(node.attempts[0]?.inputs_omitted_bytes).toBeNull();

			const [row] = await taskRows(cp.database.url, big, "sink");
			expect(row?.inputs).toBeNull();
			expect(row?.status).toBe("failed");
			expect(row?.error_kind).toBe("config_error");
			const taskId = row?.id as string;
			const io = await api.getJson<{ inputs: unknown }>(`/tasks/${taskId}/io`);
			expect(io.inputs).toBeNull();

			expect(tokens).toHaveLength(2);
			const rejected = tokens.find((t) => t !== assigned.taskToken) as string;
			expect(
				await queryRows(cp.database.url, "select 1 from api_tokens where task_id = $1", [taskId]),
			).toHaveLength(0);
			expect(
				await queryRows(cp.database.url, "select 1 from api_tokens where token_hash = $1", [
					sha(rejected),
				]),
			).toHaveLength(0);
			expect(assigned.taskToken).toBe(tokens.find((t) => t === assigned.taskToken));

			const text = await everything(big, taskId);
			for (const form of lossy(rejected)) expect(text).not.toContain(form);
			// 捕获是有效的：精确大小和派发前数的不一致写了日志（只有字节数），控制面启动时也写了日志。
			expect(hookLogs.some((line) => line.includes("不一致"))).toBe(true);
			expect(output.lines().length).toBeGreaterThan(0);
			expect((await download(taskId, rejected)).status).toBeGreaterThanOrEqual(400);

			clock.advance(120_000);
			await agent.heartbeat();
			const after = await taskRows(cp.database.url, big, "sink");
			expect(after.map((r) => [r.attempt, r.status, r.error_kind])).toEqual([
				[1, "failed", "config_error"],
			]);
		});

		it("纵深：令牌若被入库，任务已经失败，令牌照样不被认", async () => {
			const { big } = await fixture();
			await agent.nextAssign();
			await eventually(async () => expect((await api.node(big, "sink")).status).toBe("failed"));
			const [row] = await taskRows(cp.database.url, big, "sink");
			const rejected = tokens[0] as string;
			const database = openDatabase(cp.database.url, () => {});
			try {
				await database.db.transaction((tx) =>
					insertTaskCredential(
						tx,
						{ id: row?.id as string, projectId: "default" as never },
						rejected,
						null,
						new Date(),
					),
				);
			} finally {
				await database.close();
			}
			expect((await download(row?.id as string, rejected)).status).toBe(401);
		});
	});

	describe("编码时抛异常", () => {
		beforeEach(() =>
			start({
				wireBytes: () => ({ overflow: false, bytes: 10, lowerBound: 10, scannedUnits: 0 }),
				encode: (message) => {
					const token = message.body.case === "assign" ? message.body.value.taskToken : "";
					// 令牌放进异常的说明、原因链和数据库错误那样的属性里：任何一处进了日志、说明或事件都会被下面的断言抓到。
					const cause = Object.assign(new Error(`inner token=${token}`), {
						parameters: [token],
						query: `insert into x values ('${token}')`,
						detail: `Key (token)=(${token})`,
					});
					throw new EncodeFailure(`token=${token}`, { cause });
				},
			}),
		);

		it("任务以 config_error 失败，文字只有错误类型，不含令牌，库里没有输入和令牌", async () => {
			const { big } = await fixture();
			await eventually(async () => expect((await api.node(big, "sink")).status).toBe("failed"));
			const node = await api.node(big, "sink");
			expect(node.error?.kind).toBe("config_error");
			expect(node.error?.message).toBe("派发消息编码失败（错误类型 EncodeFailure）");
			const [row] = await taskRows(cp.database.url, big, "sink");
			expect(row?.inputs).toBeNull();
			const taskId = row?.id as string;
			expect(
				await queryRows(cp.database.url, "select 1 from api_tokens where task_id = $1", [taskId]),
			).toHaveLength(0);
			const text = await everything(big, taskId);
			expect(tokens.length).toBeGreaterThan(0);
			for (const token of tokens) for (const form of lossy(token)) expect(text).not.toContain(form);
			expect(output.lines().length).toBeGreaterThan(0);
		});
	});

	describe("令牌入库时事务出错（两个任务拿到同一个令牌，唯一索引冲突）", () => {
		const FIXED = newTaskToken();
		beforeEach(() => start({ newTaskToken: () => FIXED }));

		it("事务错误日志、诊断、事件里都没有令牌和它的哈希", async () => {
			agent = await FakeAgent.connect(
				cp.grpcUrl,
				{ name: "agent-a", slots: 4 },
				{ preparing: true },
			);
			const scenario = await api.orchestrationWith(document);
			const first = await api.triggerOk(scenario, { p: "x", q: "q" });
			const second = await api.triggerOk(scenario, { p: "y", q: "q" });
			await agent.ready();
			await eventually(async () =>
				expect(output.lines().some((line) => /duplicate|unique|23505|api_tokens/i.test(line))).toBe(
					true,
				),
			);
			const rows = await queryRows<{ id: string }>(
				cp.database.url,
				"select id from tasks where run_id = $1 and node_id = 'sink'",
				[first],
			);
			const text = await everything(first, rows[0]?.id as string);
			const all = `${text}\n${output.text()}\n${JSON.stringify(await api.run(second))}`;
			for (const form of forms(FIXED)) expect(all).not.toContain(form);
		});
	});
});
