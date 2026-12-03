import { useRef } from "react";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";

/**
 * 密码和「再输入一遍」两个输入框（建用户、重置密码共用）：`type="password"`，`autoComplete="new-password"`（别让浏览器把管理员自己的
 * 密码填进来，也别当成登录表单记下）。**非受控**：值只在输入框里，不进组件状态；提交时经 ref 读出并当场清空（`takePasswords`），
 * 输入时只通知调用方「输入变了」（`onInput`，用来重新算提示，不带值）。不进地址、不写日志、不存浏览器。
 */
export function PasswordFields({
	label,
	onInput,
	problems,
	passwordRef,
	againRef,
}: {
	label: string;
	/** 输入变了（不带值）：调用方经 ref 读两个输入框，重新算提示。 */
	onInput: () => void;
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
						onInput={onInput}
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
						onInput={onInput}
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

type PasswordRefs = ReturnType<typeof usePasswordRefs>;

/** 此刻两个输入框里的值（只用来算提示和提交，不存）。 */
export const peekPasswords = (refs: PasswordRefs) => ({
	password: refs.password.current?.value ?? "",
	again: refs.again.current?.value ?? "",
});

/** 当场清空两个输入框（不读值）：关闭的每条路径都先调它，退出动画期间节点还挂着，原值不能留在 DOM 里。 */
export function clearPasswords(refs: PasswordRefs) {
	for (const input of [refs.password.current, refs.again.current]) if (input) input.value = "";
}

/** 读出两个输入框里的值并当场清空：提交时调，之后才发请求。 */
export function takePasswords(refs: PasswordRefs) {
	const taken = peekPasswords(refs);
	clearPasswords(refs);
	return taken;
}
