// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { orchestration, param } from "./support/chains.js";
import { TestAccounts } from "./support/credentials.js";
import { connectPreparing, type Rig, startRig } from "./support/dispatch-fixture.js";
import { eventually } from "./support/eventually.js";
import type { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";

const TASKS = 6;
const KEYS = 600;
const PADDING = 400;
const CONTENT_BYTES = 700_000;

describe("会话没勾选项目密钥的运行：派发失败的任务分几轮处理", () => {
	let rig: Rig;
	let accounts: TestAccounts;
	let agent: FakeAgent;
	let sessionToken: string;

	beforeEach(async () => {
		rig = await startRig({ limits: { contentBytes: CONTENT_BYTES } });
		accounts = new TestAccounts(rig.cp.database.url);
		const user = await accounts.user("alice");
		await accounts.member("default", user, "editor");
		const session = await accounts.session(user, "default");
		sessionToken = await accounts.sessionTokenIn(session, user, "default");
		await publishPackage(rig.cp, "typed", "1.0.0", {
			echo: {
				outputs: ["v"],
				inputs: { properties: { must: { type: "string" } }, additionalProperties: true },
			},
		});
		agent = await connectPreparing(rig, "worker", TASKS + 4);
		await accounts.grantAgent(session, "worker");
	});
	afterEach(async () => {
		await agent.disconnect();
		await accounts.close();
		await rig.close();
	});

	const call = (method: string, path: string, body?: unknown) =>
		rig.cp.fetch(path, {
			method,
			headers: {
				authorization: `Bearer ${sessionToken}`,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});

	/** 引用的写法允许两侧有空白。 */
	const reference = (name: string) =>
		`\${{${" ".repeat(PADDING)}params.${name}${" ".repeat(PADDING)}}}`;

	const scenario = async () => {
		const inputs = Object.fromEntries(
			Array.from({ length: KEYS }, (_, i) => [`v${i}`, reference("a")]),
		);
		const created = await call("POST", "/projects/default/orchestrations", { name: "场景" });
		expect(created.status).toBe(201);
		const { id } = (await created.json()) as { id: string };
		const saved = await call("POST", `/orchestrations/${id}/versions`, {
			base_version: 0,
			document: {
				...orchestration(
					[
						[
							{
								id: "entry",
								kind: "entry",
								params: [param("a", { secret: true }), param("b", { secret: true })],
							},
							{
								id: "sink",
								kind: "package",
								package: "typed",
								node: "echo",
								inputs: { ...inputs, must: reference("a") },
							},
						],
					],
					[],
				),
				default_agent: "worker",
				packages: { typed: "1.0.0" },
			},
		});
		expect(saved.status, await saved.clone().text()).toBe(201);
		return id;
	};

	it("每个任务的失败说明都要处理场景里的引用：计入这一轮，每轮只处理一部分", async () => {
		const id = await scenario();
		const runs: string[] = [];
		for (let i = 0; i < TASKS; i++) {
			const triggered = await call("POST", `/orchestrations/${id}/runs`, { params: {} });
			expect(triggered.status, await triggered.clone().text()).toBe(201);
			runs.push(((await triggered.json()) as { id: string }).id);
		}
		await agent.ready();
		await eventually(async () => {
			for (const run of runs) expect((await rig.api.node(run, "sink")).status).toBe("failed");
		}, 30_000);
		const node = await rig.api.node(runs[0] as string, "sink");
		expect(node.error?.kind).toBe("config_error");
		expect(node.error?.message).toContain("a 是 null");

		const rounds = rig.rounds.filter((s) => s.items > 0);
		expect(rounds.reduce((n, s) => n + s.items, 0)).toBe(TASKS);
		expect(rounds.length).toBeGreaterThan(2);
		for (const round of rounds) {
			expect(round.items).toBeLessThanOrEqual(2);
			expect(round.accountedBytes).toBeGreaterThanOrEqual(round.items * KEYS * PADDING);
		}
	}, 60_000);
});
