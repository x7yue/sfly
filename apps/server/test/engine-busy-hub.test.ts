// 控制面繁忙时 Agent 登记里的数据库操作：握手、吊销凭据、停用、心跳、安装和更新上报、下线，都会结束，不拖住其它处理。
// 模拟别的处理正在改某台 Agent 的记录。

import { Writable } from "node:stream";
import { Code, ConnectError } from "@connectrpc/connect";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { loginCookie, TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { AgentUpdateState, agentClock, FakeAgent } from "./support/fake-agent.js";
import { within } from "./support/row-hold.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const LIMIT_MS = 300;
const GRACE_MS = 1500;
const OUTER_MS = LIMIT_MS * 5;

const ADMIN = { loginName: "root", password: "admin-password-1" };
const BUSY_TEXT = "控制面暂时繁忙，请稍后重试";

describe("控制面繁忙时 Agent 登记里的数据库操作", () => {
	let cp: TestControlPlane;
	const agents: FakeAgent[] = [];
	const clients: pg.Client[] = [];

	beforeEach(async () => {
		cp = await startTestControlPlane({
			engineWaits: { lockTimeoutMs: LIMIT_MS, statementTimeoutMs: 5000, borrowTimeoutMs: LIMIT_MS },
		});
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const client of clients.splice(0)) {
			await client.query("rollback").catch(() => {});
			await client.end().catch(() => {});
		}
		await Promise.all(agents.splice(0).map((agent) => agent.disconnect()));
		await cp.close();
	});

	const connect = async (name: string, token?: string) => {
		const agent = await FakeAgent.connect(cp.grpcUrl, { name, ...(token ? { token } : {}) });
		agents.push(agent);
		return agent;
	};

	const sql = async (text: string, params: unknown[] = []) => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			return await client.query(text, params);
		} finally {
			await client.end();
		}
	};

	/** 一台 Agent 在库里的整行，转成字符串好比较。 */
	const rowOf = async (name: string): Promise<string> => {
		const { rows } = await sql("select * from agents where project_id = $1 and name = $2", [
			DEFAULT_PROJECT,
			name,
		]);
		return JSON.stringify(rows[0]);
	};
	const statusOf = async (name: string): Promise<string> => JSON.parse(await rowOf(name)).status;

	/** 模拟别的处理正在改这台 Agent 的记录。 */
	const holdRow = async (name: string) => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		clients.push(client);
		await client.query("begin");
		await client.query("select 1 from agents where project_id = $1 and name = $2 for update", [
			DEFAULT_PROJECT,
			name,
		]);
		return {
			release: async () => {
				await client.query("rollback");
			},
		};
	};

	const failureOf = (work: Promise<unknown>): Promise<unknown> =>
		work.then(
			() => undefined,
			(error: unknown) => error,
		);

	/** 别的处理没被拖住：别的 Agent 的握手照常完成。 */
	const expectMutexFree = async (name: string) => {
		await within(LIMIT_MS + GRACE_MS, connect(name));
	};

	it("某台 Agent 的记录正被改动时，新的登记失败，已在线的 Agent 和资料保持原样", async () => {
		const old = await connect("a1");
		const before = await rowOf("a1");
		const hold = await holdRow("a1");
		const started = Date.now();
		const error = await within(OUTER_MS, failureOf(FakeAgent.connect(cp.grpcUrl, { name: "a1" })));
		expect(Date.now() - started).toBeLessThan(2 * LIMIT_MS + GRACE_MS);
		const connectError = ConnectError.from(error);
		expect(connectError.code).toBe(Code.Unavailable);
		expect(connectError.rawMessage).toBe(BUSY_TEXT);
		expect(old.ended).toBe(false);
		expect(await rowOf("a1")).toBe(before);
		await expectMutexFree("a2");

		await hold.release();
		const again = await connect("a1");
		await eventually(() => expect(old.ended).toBe(true));
		expect(again.ended).toBe(false);
	});

	it("繁忙时吊销凭据：连接照常断开，下线记录稍后补齐", async () => {
		const issued = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "a1");
		const logged = vi.spyOn(console, "log").mockImplementation(() => {});
		const agent = await connect("a1", issued.token);
		const hold = await holdRow("a1");

		const started = Date.now();
		const res = await within(
			OUTER_MS,
			cp.fetch(`/projects/default/agents/a1/credentials/${issued.credential.id}`, {
				method: "DELETE",
			}),
		);
		expect(res.status).toBe(204);
		expect(Date.now() - started).toBeLessThan(2 * LIMIT_MS + GRACE_MS);
		const revoked = await sql("select revoked_at from agent_credentials where id = $1", [
			issued.credential.id,
		]);
		expect(revoked.rows[0].revoked_at).not.toBeNull();
		// 吊销和断开不依赖写库：连接被关了，记录还是在线（那一条更新没有执行）。
		await eventually(() => expect(agent.ended).toBe(true));
		expect(await statusOf("a1")).toBe("online");
		const busyLines = logged.mock.calls.filter((call) => String(call[0]).includes("离线记录"));
		expect(busyLines).toHaveLength(1);
		await expectMutexFree("a2");

		await hold.release();
	});

	it("繁忙时吊销凭据没记上的离线记录：再发一次吊销补成离线", async () => {
		const issued = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "a1");
		vi.spyOn(console, "log").mockImplementation(() => {});
		const agent = await connect("a1", issued.token);
		const hold = await holdRow("a1");
		const path = `/projects/default/agents/a1/credentials/${issued.credential.id}`;
		expect((await within(OUTER_MS, cp.fetch(path, { method: "DELETE" }))).status).toBe(204);
		await eventually(() => expect(agent.ended).toBe(true));
		expect(await statusOf("a1")).toBe("online");

		await hold.release();
		expect((await cp.fetch(path, { method: "DELETE" })).status).toBe(204);
		await eventually(async () => expect(await statusOf("a1")).toBe("offline"));
	});

	it("连接结束时记录只被短暂占着：下线写入等到放开，记录写成离线", async () => {
		const agent = await connect("a1");
		const hold = await holdRow("a1");
		await agent.disconnect();
		await new Promise((resolve) => setTimeout(resolve, LIMIT_MS / 3));
		await hold.release();
		await eventually(async () => expect(await statusOf("a1")).toBe("offline"));
	});

	it("停用用户时一批 Agent 里第一台的下线写入出错（不是繁忙）：另一台照常下线，出错记进日志", async () => {
		await cp.close();
		cp = await startTestControlPlane({
			initialAdmin: ADMIN,
			engineWaits: { lockTimeoutMs: LIMIT_MS, statementTimeoutMs: 5000, borrowTimeoutMs: LIMIT_MS },
			logger: { stream: new Writable({ write: (_chunk, _encoding, done) => done() }) },
		});
		const login = await cp.fetch("/auth/login", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ login_name: ADMIN.loginName, password: ADMIN.password }),
		});
		const cookie = /sfly_login=([^;]*)/.exec(login.headers.get("set-cookie") ?? "")?.[1] ?? "";
		const accounts = new TestAccounts(cp.database.url);
		try {
			const owner = await accounts.user("alice");
			const first = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "a1", {
				userId: owner,
				userName: "alice",
			});
			const second = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "a2", {
				userId: owner,
				userName: "alice",
			});
			const a1 = await connect("a1", first.token);
			const a2 = await connect("a2", second.token);
			const errors = vi.spyOn(console, "error").mockImplementation(() => {});
			await sql(`
				create function fail_offline() returns trigger language plpgsql as $$
				begin
					raise exception 'offline write refused' using errcode = 'P0001';
				end $$;
				create trigger fail_offline before update on agents
					for each row when (new.name = 'a1' and new.status = 'offline') execute function fail_offline();
			`);
			const res = await within(
				OUTER_MS * 4,
				cp.fetch(`/users/${owner}/disable`, { method: "POST", headers: loginCookie(cookie) }),
			);
			// 停用本身成功；一批里 a1 的下线写入出错，a2 照常下线，出错记在日志里。
			expect(res.status).toBe(200);
			await eventually(() => expect(a1.ended && a2.ended).toBe(true));
			await eventually(async () => expect(await statusOf("a2")).toBe("offline"));
			expect(await statusOf("a1")).toBe("online");
			await eventually(() =>
				expect(
					errors.mock.calls.some((call) => String(call[0]).includes("断开他的开发 Agent 失败")),
				).toBe(true),
			);
		} finally {
			await accounts.close();
		}
	});

	it("繁忙时停用同一用户的两台 Agent 的连接：遇到繁忙就停，放开后两行都补齐", async () => {
		const wait = 1000;
		await cp.close();
		cp = await startTestControlPlane({
			initialAdmin: ADMIN,
			engineWaits: { lockTimeoutMs: wait, statementTimeoutMs: 5000, borrowTimeoutMs: wait },
		});
		const login = await cp.fetch("/auth/login", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ login_name: ADMIN.loginName, password: ADMIN.password }),
		});
		const cookie = /sfly_login=([^;]*)/.exec(login.headers.get("set-cookie") ?? "")?.[1] ?? "";
		const accounts = new TestAccounts(cp.database.url);
		try {
			const owner = await accounts.user("alice");
			const first = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "a1", {
				userId: owner,
				userName: "alice",
			});
			const second = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "a2", {
				userId: owner,
				userName: "alice",
			});
			const a1 = await connect("a1", first.token);
			const a2 = await connect("a2", second.token);
			const logged = vi.spyOn(console, "log").mockImplementation(() => {});
			const holdFirst = await holdRow("a1");
			const holdSecond = await holdRow("a2");

			const started = Date.now();
			const disabled = await cp.fetch(`/users/${owner}/disable`, {
				method: "POST",
				headers: loginCookie(cookie),
			});
			// 请求自己遇到第一个繁忙就停。
			const elapsed = Date.now() - started;
			expect(disabled.status).toBe(200);
			expect(elapsed).toBeLessThan(wait * 1.7);
			await eventually(() => expect(a1.ended && a2.ended).toBe(true));
			await within(wait * 5, connect("a3"));
			// 吊销之后的下线写入遇到第一个繁忙就停：只记了一条，第二台没有再去写。
			expect(logged.mock.calls.filter((call) => String(call[0]).includes("离线记录"))).toHaveLength(
				1,
			);
			expect(await statusOf("a1")).toBe("online");
			expect(await statusOf("a2")).toBe("online");

			await holdFirst.release();
			await holdSecond.release();
			// 再停用一次：碰到上次没记上的表项，把两行补成离线。
			const again = await cp.fetch(`/users/${owner}/disable`, {
				method: "POST",
				headers: loginCookie(cookie),
			});
			expect(again.status).toBe(200);
			await eventually(async () => {
				expect(await statusOf("a1")).toBe("offline");
				expect(await statusOf("a2")).toBe("offline");
			});
		} finally {
			await accounts.close();
		}
	});

	it("吊销时某台 Agent 的下线写入出错（不是繁忙）：请求以该错误失败，另一台的下线照常写入", async () => {
		const first = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "a1");
		const second = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "a2");
		await connect("a1", first.token);
		await connect("a2", second.token);
		// 写成离线时抛一个普通错误（不属于繁忙类）。
		await sql(`
			create function fail_offline() returns trigger language plpgsql as $$
			begin
				raise exception 'offline write refused' using errcode = 'P0001';
			end $$;
			create trigger fail_offline before update on agents
				for each row when (new.name = 'a1' and new.status = 'offline') execute function fail_offline();
		`);
		const [r1, r2] = await within(
			OUTER_MS * 4,
			Promise.all([
				cp.fetch(`/projects/default/agents/a1/credentials/${first.credential.id}`, {
					method: "DELETE",
				}),
				cp.fetch(`/projects/default/agents/a2/credentials/${second.credential.id}`, {
					method: "DELETE",
				}),
			]),
		);
		expect(r1.status).toBe(500);
		expect(r2.status).toBe(204);
		await eventually(async () => expect(await statusOf("a2")).toBe("offline"));
		expect(await statusOf("a1")).toBe("online");
	});

	it("繁忙时停用 Agent 要么全部生效要么全部没有生效", async () => {
		const agent = await connect("a1");
		const before = await rowOf("a1");
		const hold = await holdRow("a1");

		const started = Date.now();
		const res = await within(
			OUTER_MS,
			cp.fetch("/projects/default/agents/a1/disable", { method: "POST" }),
		);
		expect(res.status).toBe(503);
		expect(Date.now() - started).toBeLessThan(2 * LIMIT_MS + GRACE_MS);
		expect(await rowOf("a1")).toBe(before);
		expect(agent.ended).toBe(false);
		await expectMutexFree("a2");

		await hold.release();
		const ok = await cp.fetch("/projects/default/agents/a1/disable", { method: "POST" });
		expect(ok.status).toBe(204);
		await eventually(() => expect(agent.ended).toBe(true));
		expect(await statusOf("a1")).toBe("offline");
		expect(JSON.parse(await rowOf("a1")).disabled_at).not.toBeNull();
	});

	it("停用的三步里最后一步没有执行完：停用没有生效，已写的部分也回滚", async () => {
		await cp.close();
		cp = await startTestControlPlane({
			engineWaits: { lockTimeoutMs: 5000, statementTimeoutMs: LIMIT_MS, borrowTimeoutMs: LIMIT_MS },
		});
		const agent = await connect("a1");
		await sql(`
			create function slow_offline() returns trigger language plpgsql as $$
			begin
				perform pg_sleep(1);
				return new;
			end $$;
			create trigger slow_offline before update on agents
				for each row when (new.status = 'offline') execute function slow_offline();
		`);
		const res = await within(
			OUTER_MS * 4,
			cp.fetch("/projects/default/agents/a1/disable", { method: "POST" }),
		);
		expect(res.status).toBe(503);
		expect(JSON.parse(await rowOf("a1")).disabled_at).toBeNull();
		expect(await statusOf("a1")).toBe("online");
		expect(agent.ended).toBe(false);
	});

	const reports: Array<[string, (agent: FakeAgent) => Promise<void>]> = [
		[
			"心跳带的时钟读数",
			async (agent) => {
				await agent.heartbeat(agent.held, agentClock(Date.now() + 5000, 1234));
			},
		],
		[
			"安装状态上报",
			async (agent) => {
				agent.send({
					case: "install",
					value: {
						package: "sfly-stub",
						version: "0.2.0",
						state: 1,
						taskId: "",
						installedPackages: [{ name: "sfly-stub", version: "0.1.0" }],
					},
				});
				await agent.sync();
			},
		],
		[
			"更新状态上报",
			async (agent) => {
				agent.send({
					case: "heartbeat",
					value: { update: { state: AgentUpdateState.WAITING_FOR_TASKS, remainingTasks: 1 } },
				});
				await agent.sync();
			},
		],
	];

	describe("繁忙时心跳、安装和更新上报被丢弃，下一次上报覆盖", () => {
		for (const [name, report] of reports) {
			it(name, async () => {
				const agent = await connect("a1");
				const before = await rowOf("a1");
				const hold = await holdRow("a1");
				const started = Date.now();
				await within(OUTER_MS, report(agent));
				expect(Date.now() - started).toBeLessThan(2 * LIMIT_MS + GRACE_MS);
				expect(await rowOf("a1")).toBe(before);
				expect(agent.ended).toBe(false);
				await expectMutexFree("a2");

				await hold.release();
				await within(OUTER_MS, report(agent));
				expect(await rowOf("a1")).not.toBe(before);
			});
		}
	});

	it("繁忙时连接结束的下线写入没做完：没有未处理的错误，别的处理照常，记录保持在线", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const agent = await connect("a1");
			const hold = await holdRow("a1");
			await agent.disconnect();
			await new Promise((resolve) => setTimeout(resolve, 2 * LIMIT_MS + 200));
			expect(await statusOf("a1")).toBe("online");
			await expectMutexFree("a2");
			expect(unhandled).toEqual([]);
			await hold.release();
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});
});
