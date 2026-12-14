import type { BrowserContext } from "@playwright/test";
import type { ProjectRole } from "../../server/src/db/schema.js";
import { bearer, TestAccounts } from "../../server/test/support/credentials.js";
import {
	FakeAgent,
	forgetIssuedCredential,
	type HelloInit,
} from "../../server/test/support/fake-agent.js";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";

// Agent 页的凭据种类和停用状态（#492）：e2e 造这些状态用的辅助。页面是只读的，状态走和管理员同样的接口、或直接写库。

/**
 * 让这台 Agent 最近一次连接用的凭据是 `kind`：断开、按目标认身份方式重连，返回新的连接（`null` 时返回 undefined）。
 *
 * 不能改 `last_auth_kind` 那一列来造：连接活着时这个值跟着连接走（生产里只有 `attach` 写它），管理读取在有活连接时
 * 以连接为准（#1139），改列造出来的是产品走不到的状态。`shared` 要控制面上登记着共享令牌、`none` 要不带凭据，
 * 两者在真实部署里互斥（配了共享令牌就不接受不带凭据的连接），这里按目标切换登记再重连。
 */
export async function setAuthKind(
	controlPlane: TestControlPlane,
	connected: FakeAgent,
	hello: HelloInit,
	kind: "agent" | "shared" | "none" | null,
): Promise<FakeAgent | undefined> {
	const accounts = new TestAccounts(controlPlane.database.url);
	// 和 `connectAgent` 的默认一致：不写版本就用控制面的版本（版本不一致的 Agent 不会被派任务，ADR 0014）。
	const versioned: HelloInit = { agentVersion: controlPlane.version, ...hello };
	try {
		await connected.disconnect();
		if (kind === null) {
			// 「没记过」只可能是没有活连接的老登记：离线之后库里那一列才是准的。
			await accounts.agentAuthKind(hello.name, null);
			return undefined;
		}
		if (kind === "shared") {
			// 这个项目里这个名字签过 Agent 凭据时，只认凭据（ADR 0029「迁移与过渡」）：先撤掉，才连得出共享令牌的样子。
			await accounts.clearAgentCredentials(hello.name);
			// 撤掉之后缓存里的旧凭据已经失效，下一次不带令牌的连接要重新签发。
			forgetIssuedCredential(controlPlane.grpcUrl, hello.name);
			const token = await accounts.sharedAgentToken();
			return await FakeAgent.connect(
				controlPlane.grpcUrl,
				{ ...versioned, token },
				{
					clock: controlPlane.clock,
				},
			);
		}
		// 同上：有 Agent 凭据的名字连不出「没有凭据」的样子。
		await accounts.clearAgentCredentials(hello.name);
		forgetIssuedCredential(controlPlane.grpcUrl, hello.name);
		await accounts.clearSharedAgentTokens();
		return await FakeAgent.connect(
			controlPlane.grpcUrl,
			kind === "none" ? { ...versioned, token: "" } : versioned,
			{ clock: controlPlane.clock },
		);
	} finally {
		await accounts.close();
	}
}

/** 停用或恢复一台 Agent：和控制台以后用的是同一个接口（项目管理员，`POST /agents/:name/disable|enable`）。 */
export async function setAgentDisabled(
	controlPlane: TestControlPlane,
	name: string,
	disabled: boolean,
): Promise<void> {
	const accounts = new TestAccounts(controlPlane.database.url);
	try {
		const boss = await accounts.userNamed("agentadmin");
		await accounts.member("default", boss, "project_admin");
		const token = await accounts.personalToken(boss);
		const response = await controlPlane.fetch(
			`/projects/default/agents/${name}/${disabled ? "disable" : "enable"}`,
			{
				method: "POST",
				headers: bearer(token),
			},
		);
		if (response.status !== 204) throw new Error(`停用或恢复 ${name} 失败：${response.status}`);
	} finally {
		await accounts.close();
	}
}

/**
 * 页面以某个人登录（Agent 的凭据、停用要登录和「管理」范围）：造用户、成员（`role` 为 null 是不是成员）、登录 Cookie；
 * `platformAdmin` 是平台管理员。返回同一个人的个人令牌（测试里直接调接口、核对列表接口的响应用）。
 */
export async function signInAs(
	context: BrowserContext,
	controlPlane: TestControlPlane,
	who: { login: string; role: ProjectRole | null; platformAdmin?: boolean },
): Promise<{ token: string; headers: Record<string, string> }> {
	const accounts = new TestAccounts(controlPlane.database.url);
	try {
		const user = await accounts.userNamed(who.login, {
			displayName: who.login,
			admin: who.platformAdmin ?? false,
		});
		if (who.role !== null) await accounts.member("default", user, who.role);
		await context.addCookies([
			{ name: "sfly_login", value: await accounts.login(user), url: controlPlane.httpUrl },
		]);
		const token = await accounts.personalToken(user);
		return { token, headers: bearer(token) };
	} finally {
		await accounts.close();
	}
}

/** 停用一个用户：他的登录和令牌立即失效（页面再发请求拿到 401）。 */
export async function disableUser(controlPlane: TestControlPlane, login: string): Promise<void> {
	const accounts = new TestAccounts(controlPlane.database.url);
	try {
		await accounts.disable(await accounts.userNamed(login));
	} finally {
		await accounts.close();
	}
}

/** 页面以项目管理员登录。 */
export const signInAsAdmin = (context: BrowserContext, controlPlane: TestControlPlane) =>
	signInAs(context, controlPlane, { login: "agentadmin", role: "project_admin" });

/** 把一台 Agent 的凭据全部删掉（只在测试里：造「这个名字还没有签发过凭据」的空列表，真实的接口不会让它发生）。 */
export async function clearCredentials(
	controlPlane: TestControlPlane,
	name: string,
): Promise<void> {
	const accounts = new TestAccounts(controlPlane.database.url);
	try {
		await accounts.clearAgentCredentials(name);
	} finally {
		await accounts.close();
	}
}
