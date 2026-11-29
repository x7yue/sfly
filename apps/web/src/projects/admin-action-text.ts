import type { AdminActionView } from "@sfly/schema";
import { PROJECTS } from "#/lib/copy";

/**
 * 项目设置页「平台管理员的操作」里一条记录的说法（#499）。接口照原样显示（方法和路径模板），资源、经哪个凭据、当时的角色、
 * 结果各写成一句短话；结果只有 2xx、3xx、4xx 说明了做没做成，没有状态码和 5xx 都是「结果未知」（契约里的约定）。
 */

const RESOURCE_KIND_LABEL: Record<string, string> = {
	scenario: "场景",
	run: "运行",
	task: "任务",
	session: "会话",
	agent: "Agent",
	package: "节点包",
	feishu_bot: "飞书机器人",
	project: "项目",
	member: "成员",
};

/** 资源类别的中文名；没见过的类别照原样。 */
export const resourceKindLabel = (kind: string): string => RESOURCE_KIND_LABEL[kind] ?? kind;

export type ActionOutcome = "done" | "refused" | "unknown";

/** 这次写做没做成：2xx、3xx 做成了，4xx 被拒绝了，没有状态码或 5xx 是结果未知。 */
export function actionOutcome(status: number | null): ActionOutcome {
	if (status === null || status >= 500) return "unknown";
	return status >= 400 ? "refused" : "done";
}

export function outcomeText(status: number | null): string {
	const outcome = actionOutcome(status);
	if (outcome === "unknown") return status === null ? "结果未知" : `结果未知（${status}）`;
	return `${outcome === "done" ? "做成了" : "被拒绝"}（${status}）`;
}

/** 他那时在项目里的角色。 */
export const memberRoleText = (role: AdminActionView["member_role"]): string =>
	role === null ? "不是成员" : `${PROJECTS.role[role]}（角色不够）`;

/** 经哪个凭据：令牌写名称，登录写「控制台登录」。 */
export const viaText = (tokenName: string | null): string =>
	tokenName === null ? "控制台登录" : `令牌「${tokenName}」`;
