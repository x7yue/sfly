// 命令行里的待批准的操作（#496）：真实的 sfly 进程带着会话令牌对着测试控制面 `sfly scenario push` 一个没勾选的场景，
// 控制面回 202，命令退出码 7，输出操作 ID、会话 ID 和查结果的命令；人批准之后 `sfly operation wait` 退出码 0。
// 值都是假值。
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PendingOperationView } from "@sfly/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { bearer, TestAccounts } from "./support/credentials.js";
import { nodePackageArchive, publishPackage } from "./support/package-archive.js";
import { sfly } from "./support/sfly-cli.js";
import { makeTempDir } from "./support/temp-dir.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const DOCUMENT = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [{ name: "host", type: "string", default: "a" }] },
		{ id: "a", kind: "package", package: "stub", node: "echo" },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
};

interface ScenarioFile {
	scenario: string;
	base_version: number;
	document: { nodes: { id: string; params?: { default?: unknown }[] }[] };
}

describe("命令行里的待批准的操作（#496）", { timeout: 60_000 }, () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let dir: string;
	let scenario: string;
	let sessionId: string;
	let sessionEnv: Record<string, string>;
	let approverToken: string;

	const cli = (env: Record<string, string> | undefined, ...args: string[]) =>
		sfly([...args, "--server", cp.httpUrl], env ? { env } : {});
	const head = async () =>
		(await new ApiClient(cp).getJson<{ number: number }>(`/orchestrations/${scenario}/head`))
			.number;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		accounts = new TestAccounts(cp.database.url);
		dir = await makeTempDir("sfly-cli-pending-");
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		const editor = await accounts.user("op_editor", { displayName: "小编" });
		await accounts.member("default", editor, "editor");
		const approver = await accounts.user("op_approver", { displayName: "小审" });
		await accounts.member("default", approver, "editor");
		approverToken = await accounts.personalToken(approver);
		scenario = await new ApiClient(cp).orchestrationWith(DOCUMENT, "巡检");
		// 会话没有勾选这个场景：会话令牌改它是越权、可以批准的写。
		sessionId = await accounts.session(editor, "default", { title: "改巡检" });
		sessionEnv = {
			SFLY_API_TOKEN: await accounts.sessionTokenIn(sessionId, editor, "default"),
			SFLY_SESSION_ID: sessionId,
		};
	});
	afterAll(async () => {
		await accounts?.close();
		await cp?.close();
	});

	it("会话令牌 push 没勾选的场景：退出码 7、输出操作 ID；人批准之后 sfly operation wait 退出码 0", async () => {
		const file = join(dir, "scenario.json");
		const pulled = await cli(undefined, "scenario", "pull", scenario, "-o", file);
		expect(pulled.code, pulled.stderr).toBe(0);
		const content = JSON.parse(await readFile(file, "utf8")) as ScenarioFile;
		const params = content.document.nodes[0]?.params;
		if (params?.[0]) params[0].default = "b";
		await writeFile(file, JSON.stringify(content, null, 2));

		const pushed = await cli(sessionEnv, "scenario", "push", file);
		expect(pushed.code, `${pushed.stdout}\n${pushed.stderr}`).toBe(7);
		expect(pushed.stdout).toContain("等人批准");
		const operationId = /待批准的操作：(\S+)/.exec(pushed.stdout)?.[1];
		expect(operationId).toMatch(/^[0-9a-f-]{36}$/);
		expect(pushed.stdout).toContain(`会话：${sessionId}`);
		expect(pushed.stdout).toContain(`sfly operation wait ${sessionId} ${operationId}`);
		expect(await head()).toBe(1);
		// 没有保存：文件里的 base_version 没有被改成新版本号。
		expect((JSON.parse(await readFile(file, "utf8")) as ScenarioFile).base_version).toBe(1);

		// --json：同一个会话重复提交完全相同的请求，是同一条操作。
		const json = await cli(sessionEnv, "scenario", "push", file, "--json");
		expect(json.code, json.stderr).toBe(7);
		const accepted = JSON.parse(json.stdout) as {
			pending_operation: PendingOperationView;
			next: string;
		};
		expect(accepted.pending_operation).toMatchObject({
			id: operationId,
			session_id: sessionId,
			status: "pending",
			method: "POST",
			path: `/orchestrations/${scenario}/versions`,
		});
		expect(accepted.next).toBe(`sfly operation wait ${sessionId} ${operationId}`);

		const waiting = await cli(
			sessionEnv,
			"operation",
			"wait",
			sessionId,
			String(operationId),
			"--timeout",
			"0.2",
		);
		expect(waiting.code, waiting.stderr).toBe(124);

		const approved = await cp.fetch(`/sessions/${sessionId}/operations/${operationId}/approve`, {
			method: "POST",
			headers: bearer(approverToken),
		});
		expect(approved.status, await approved.clone().text()).toBe(200);

		const waited = await cli(sessionEnv, "operation", "wait", sessionId, String(operationId));
		expect(waited.code, waited.stderr).toBe(0);
		expect(waited.stdout).toContain("执行成功");
		expect(waited.stdout).toContain("执行结果：HTTP 201");
		expect(await head()).toBe(2);
	});

	it("会话令牌 sfly publish 正式版本：退出码 7、输出操作 ID，没有发布；人批准之后 operation wait 退出码 0，发布记录写经哪个会话", async () => {
		const archive = join(dir, "pub-demo-1.0.0.sflypkg");
		await writeFile(archive, nodePackageArchive("pub-demo", "1.0.0", { echo: ["v"] }));
		const published = await cli(sessionEnv, "publish", archive);
		expect(published.code, `${published.stdout}\n${published.stderr}`).toBe(7);
		expect(published.stdout).toContain("等人批准");
		expect(published.stdout).not.toContain("已发布");
		const operationId = /待批准的操作：(\S+)/.exec(published.stdout)?.[1];
		expect(operationId).toMatch(/^[0-9a-f-]{36}$/);
		const versions = () => cp.fetch("/projects/default/packages/pub-demo/versions/1.0.0");
		expect((await versions()).status).toBe(404);

		const approved = await cp.fetch(`/sessions/${sessionId}/operations/${operationId}/approve`, {
			method: "POST",
			headers: bearer(approverToken),
		});
		expect(approved.status, await approved.clone().text()).toBe(200);
		const waited = await cli(sessionEnv, "operation", "wait", sessionId, String(operationId));
		expect(waited.code, waited.stderr).toBe(0);
		expect(waited.stdout).toContain("执行结果：HTTP 201");
		const view = await versions();
		expect(view.status).toBe(200);
		expect(await view.json()).toMatchObject({ published_session_id: sessionId });
	});

	it("人自己的凭据 push 同一个场景照常保存，退出码 0（不会收到 202）", async () => {
		const file = join(dir, "scenario-by-person.json");
		const pulled = await cli(undefined, "scenario", "pull", scenario, "-o", file);
		expect(pulled.code, pulled.stderr).toBe(0);
		const content = JSON.parse(await readFile(file, "utf8")) as ScenarioFile;
		const params = content.document.nodes[0]?.params;
		if (params?.[0]) params[0].default = "c";
		await writeFile(file, JSON.stringify(content, null, 2));

		const before = await head();
		const pushed = await cli(undefined, "scenario", "push", file);
		expect(pushed.code, pushed.stderr).toBe(0);
		expect(pushed.stdout).not.toContain("等人批准");
		expect(await head()).toBe(before + 1);
	});
});
