import type { AdminActionView } from "@sfly/schema";
import { PROJECTS } from "#/lib/copy";
import { type MemberField, member } from "#/lib/member-fields";
import { fixed, type TextPart } from "#/lib/untrusted-text";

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

/** 经哪个凭据：令牌写名称（令牌的名称是人写的，在自己的边界上按单行处理），登录写「控制台登录」。 */
export const viaParts = (tokenName: string | null): TextPart[] =>
	tokenName === null
		? [fixed`控制台登录`]
		: [fixed`令牌「`, member("token.name", tokenName), fixed`」`];

/**
 * 资源的定位值是成员写的名字的类别（删除飞书机器人时是机器人名，节点包是包名）：显示时按字段表。别的类别的值（ID、Agent 名、
 * 登录名）也不假定干净，按单行的不可信文字显示（`admin-actions.tsx`）。链接、定位用原值。
 */
const RESOURCE_NAME_FIELD: Partial<Record<string, MemberField>> = {
	feishu_bot: "feishu_bot.name",
	package: "package.name",
};

export const resourceNameField = (kind: string): MemberField | undefined =>
	RESOURCE_NAME_FIELD[kind];
