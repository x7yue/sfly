import type { PendingOperationAccepted } from "@sfly/schema";
import { actAs, bearer, TestAccounts } from "../../server/test/support/credentials.js";
import {
	packageArchive,
	packageMetadata,
	publishInit,
} from "../../server/test/support/package-archive.js";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import { expect } from "./fixtures";
import { scenarioUsing } from "./support";

// 待批准的操作（#496）的 e2e 和视觉用例共用：用真的控制面造——会话令牌对没勾选的场景保存版本，控制面存成待批准的操作（202）。

export const TITLE = "把巡检的超时调到 10 秒";

/**
 * 编辑者「小编」在 `project` 里建的会话（直接写库，没有勾选）和它的会话令牌；`scenario` 是同一个项目里一个没勾选的场景（第 1 版）。
 * `project` 不是默认项目时先建这个项目（测试控制面默认的用户是平台管理员，在里面发布节点包、建场景）。
 */
export async function setupPendingOperations(controlPlane: TestControlPlane, project = "default") {
	const accounts = new TestAccounts(controlPlane.database.url);
	try {
		await accounts.project(project);
		await send(
			controlPlane,
			`/projects/${project}/packages`,
			publishInit(packageArchive(packageMetadata())),
			"发布节点包",
		);
		const scenario = await createScenarioIn(controlPlane, project);
		const editor = await accounts.userNamed("ops_editor", { displayName: "小编" });
		await accounts.member(project, editor, "editor");
		const session = await accounts.session(editor, project, { title: TITLE });
		const token = bearer(
			await accounts.sessionTokenIn(session, editor, project, {
				name: `会话：${TITLE}`,
				scopes: ["read", "run", "edit", "session_build"],
			}),
		);
		return { scenario, session, token, editor };
	} finally {
		await accounts.close();
	}
}

async function send(
	controlPlane: TestControlPlane,
	path: string,
	init: RequestInit,
	what: string,
): Promise<Response> {
	const res = await controlPlane.fetch(path, init);
	if (!res.ok) throw new Error(`${what}: HTTP ${res.status} ${await res.text()}`);
	return res;
}

/** 平台管理员在 `project` 里建场景「巡检」并保存第 1 版（`scenarioUsing("agent-a")`）；返回场景 ID。 */
async function createScenarioIn(controlPlane: TestControlPlane, project: string): Promise<string> {
	const json = (body: unknown): RequestInit => ({
		method: "POST",
		headers: { "content-type": "application/json", ...actAs("tester") },
		body: JSON.stringify(body),
	});
	const res = await send(
		controlPlane,
		`/projects/${project}/orchestrations`,
		json({ name: "巡检" }),
		"新建场景",
	);
	const { id } = (await res.json()) as { id: string };
	await send(
		controlPlane,
		`/orchestrations/${id}/versions`,
		json({ base_version: 0, document: scenarioUsing("agent-a") }),
		"保存场景版本",
	);
	return id;
}

/**
 * 会话令牌对没勾选的场景保存一个版本（默认 Agent 是 `agent`）：202，返回操作。同一个会话里完全相同的请求返回同一条操作，
 * 要几条不同的就换 `agent`。给了 `host` 时同时把 ping 节点的 `inputs.host` 改成它（第 1 版是 `h`）：改的是另一处，
 * 这一条要做的几行（`summary`）和只换 Agent 的那条不一样。
 */
export async function submitSave(
	controlPlane: TestControlPlane,
	token: Record<string, string>,
	scenario: string,
	agent = "agent-b",
	host?: string,
) {
	const document = scenarioUsing(agent);
	if (host !== undefined) {
		for (const node of document.nodes) if (node.inputs !== undefined) node.inputs = { host };
	}
	const res = await controlPlane.fetch(`/orchestrations/${scenario}/versions`, {
		method: "POST",
		headers: { "content-type": "application/json", ...token },
		body: JSON.stringify({ document, base_version: 1 }),
	});
	expect(res.status, await res.clone().text()).toBe(202);
	return ((await res.json()) as PendingOperationAccepted).pending_operation;
}

/** 以默认的测试用户（项目管理员）批准或拒绝一条操作，相当于另一个人在别处处理了它。 */
export async function decide(
	controlPlane: TestControlPlane,
	session: string,
	operation: string,
	verb: "approve" | "reject",
): Promise<void> {
	const res = await controlPlane.fetch(`/sessions/${session}/operations/${operation}/${verb}`, {
		method: "POST",
	});
	expect(res.status, await res.clone().text()).toBe(200);
}
