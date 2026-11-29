import type { PendingOperationAccepted } from "@sfly/schema";
import { bearer, TestAccounts } from "../../server/test/support/credentials.js";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import { expect } from "./fixtures";
import { createScenario, publishPackage, scenarioUsing } from "./support";

// 待批准的操作（#496）的 e2e 和视觉用例共用：用真的控制面造——会话令牌对没勾选的场景保存版本，控制面存成待批准的操作（202）。

export const TITLE = "把巡检的超时调到 10 秒";

/** 编辑者「小编」建的会话（直接写库，没有勾选）和它的会话令牌；`scenario` 是一个没勾选的场景（第 1 版）。 */
export async function setupPendingOperations(controlPlane: TestControlPlane) {
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "巡检", scenarioUsing("agent-a"));
	const accounts = new TestAccounts(controlPlane.database.url);
	try {
		const editor = await accounts.userNamed("ops_editor", { displayName: "小编" });
		await accounts.member("default", editor, "editor");
		const session = await accounts.session(editor, "default", { title: TITLE });
		const token = bearer(
			await accounts.sessionTokenIn(session, editor, "default", {
				name: `会话：${TITLE}`,
				scopes: ["read", "run", "edit", "session_build"],
			}),
		);
		return { scenario, session, token, editor };
	} finally {
		await accounts.close();
	}
}

/**
 * 会话令牌对没勾选的场景保存一个版本（默认 Agent 是 `agent`）：202，返回操作。同一个会话里完全相同的请求返回同一条操作，
 * 要几条不同的就换 `agent`。
 */
export async function submitSave(
	controlPlane: TestControlPlane,
	token: Record<string, string>,
	scenario: string,
	agent = "agent-b",
) {
	const res = await controlPlane.fetch(`/orchestrations/${scenario}/versions`, {
		method: "POST",
		headers: { "content-type": "application/json", ...token },
		body: JSON.stringify({ document: scenarioUsing(agent), base_version: 1 }),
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
