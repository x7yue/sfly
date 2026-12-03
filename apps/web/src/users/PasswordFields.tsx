import { useRef } from "react";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";

/**
 * 密码和「再输入一遍」两个输入框（建用户、重置密码共用）：`type="password"`，`autoComplete="new-password"`（别让浏览器把管理员自己的
 * 密码填进来，也别当成登录表单记下）。值只放在调用处的组件状态里：不进地址、不写日志、不存浏览器。
 */
export function PasswordFields({
	label,
	password,
	again,
	onPassword,
	onAgain,
	problems,
	passwordRef,
	againRef,
}: {
	label: string;
	password: string;
	again: string;
	onPassword: (value: string) => void;
	onAgain: (value: string) => void;
	/** 已经该让人看到的提示（第一次提交之前不传）。 */
	problems: { password?: string | undefined; again?: string | undefined };
	passwordRef: React.RefObject<HTMLInputElement | null>;
	againRef: React.RefObject<HTMLInputElement | null>;
}) {
	return (
		<>
			<FormField label={label} required error={problems.password}>
				{(control) => (
					<Input
						{...control}
						ref={passwordRef}
						type="password"
						autoComplete="new-password"
						value={password}
						onChange={(e) => onPassword(e.target.value)}
					/>
				)}
			</FormField>
			<FormField label={`再输入一遍${label}`} required error={problems.again}>
				{(control) => (
					<Input
						{...control}
						ref={againRef}
						type="password"
						autoComplete="new-password"
						value={again}
						onChange={(e) => onAgain(e.target.value)}
					/>
				)}
			</FormField>
		</>
	);
}

export const usePasswordRefs = () => ({
	password: useRef<HTMLInputElement>(null),
	again: useRef<HTMLInputElement>(null),
});
