import type { Scope } from "@sfly/schema";
import { useProjectScopes } from "#/lib/project";

/**
 * 能不能看到 Agent 的管理操作（凭据的签发和吊销、停用和恢复）：这四个写接口要登录（Cookie 或个人令牌，不认项目令牌和会话令牌）
 * 和项目的「管理」范围（ADR 0029）；列出一台 Agent 的凭据只要「读」。
 * 范围是我此刻在页面所在的项目里有的（`GET /projects` 每项带的，#499，控制面按和访问检查同一个算法现算）：
 * 还没取到、范围里没有「管理」（编辑者、只读成员）都看不到。
 * 这只是让页面少显示点不了的按钮：服务端对每个请求照样检查，范围不够的请求是 403，对话框里写明原因（`AdminErrorText`）。
 */
export const canAdminAgents = (scopes: readonly Scope[]): boolean => scopes.includes("manage");

export function useCanAdminAgents(): boolean {
	return canAdminAgents(useProjectScopes());
}
