import {
	AccountDisplayName,
	LOGIN_NAME_RULE,
	LoginName,
	NewPassword,
	PASSWORD_MIN_LENGTH,
} from "@sfly/schema";
import { ApiError } from "#/lib/api";
import { errorText } from "#/lib/format";

/**
 * 用户管理页的表单检查和错误文字（#1090）。检查规则就是控制面认的那几条（`@sfly/schema` 的登录名、显示名、新密码），
 * 页面上先查一遍，让人少等一次来回；服务端照样检查，页面不是边界。
 */

export const loginNameProblem = (loginName: string): string | undefined => {
	const text = loginName.trim();
	if (text === "") return "填写登录名";
	return LoginName.safeParse(text).success ? undefined : LOGIN_NAME_RULE;
};

export const displayNameProblem = (displayName: string): string | undefined =>
	AccountDisplayName.safeParse(displayName).error?.issues[0]?.message;

/** 密码和「再输入一遍」的检查：消息里没有密码本身，也不带它的任何部分。 */
export const passwordProblems = (
	password: string,
	again: string,
): { password?: string; again?: string } => {
	const first = NewPassword.safeParse(password);
	return {
		...(first.success
			? {}
			: {
					password:
						password === ""
							? `填写密码（至少 ${PASSWORD_MIN_LENGTH} 个字符）`
							: (first.error.issues[0]?.message ?? "密码不合格"),
				}),
		...(again === ""
			? { again: "再输入一遍密码" }
			: again === password
				? {}
				: { again: "两次输入的密码不一致" }),
	};
};

export type UserAction = "create" | "disable" | "enable" | "reset-password";

const LEAD: Record<UserAction, string> = {
	create: "没有建成",
	disable: "没有停用",
	enable: "没有恢复",
	"reset-password": "没有重置密码",
};

/**
 * 操作失败时写在弹窗里的话。只用错误码和控制面给的 `message`（不含请求里的密码，也不碰 `details`）：失败的页面不回显密码。
 * 停用自己、重置自己的密码按控制面的错误码说明原因，后者指向账号菜单里的「修改密码」。
 */
export function userActionError(action: UserAction, error: unknown): string {
	const lead = LEAD[action];
	if (error instanceof ApiError) {
		switch (error.code) {
			case "login_name_taken":
				return `${lead}：这个登录名已经有人用了，换一个`;
			case "cannot_disable_self":
				return `${lead}：不能停用自己，让另一位平台管理员来停用`;
			case "cannot_reset_self":
				return `${lead}：不能重置自己的密码，请用账号菜单里的「修改密码」`;
			case "not_found":
				return `${lead}：没有这个用户，刷新页面再看`;
			default: {
				// 写在 FormAlert 里（它把字符串当成别人写的文字处理）。
				const reason = error.message;
				return `${lead}：${reason}`;
			}
		}
	}
	return `${lead}：${errorText(error)}`;
}
