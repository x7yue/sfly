import { secretsApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import { apiQuery } from "#/lib/api";
import { member } from "#/lib/member-fields";
import { hasScope, useProject, useProjectScopes } from "#/lib/project";
import { fixed, isPlainText, untrusted, untrustedPartsPlain } from "#/lib/untrusted-text";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";

/** 填项目密钥名时给的提示：能看项目密钥的人可以从列表里选，其他人只能照管理员告诉的名字填。 */
export const SECRET_NAME_HELP = {
	manage: "从项目密钥里选，或直接输入",
	other: "填项目管理员设置的密钥名",
} as const;

/** 当前用户在页面所在的项目里有「管理」范围：能列出项目密钥（`GET /projects/:project/secrets` 要这个范围）。和账号菜单、Agent 管理的判断一致。 */
export function useCanListSecrets(): boolean {
	return hasScope(useProjectScopes(), "manage");
}

/**
 * 预设里引用项目密钥时填密钥名的输入框。有「管理」范围的人给出项目里已有的密钥名作候选（`<datalist>`，也能直接输入）；
 * 没有这个范围的人是普通文本框。密钥在不在项目里，保存时由控制面检查。`aria` 是 ParamField 给控件的标签、错误关联属性。
 */
export function SecretNameInput({
	aria,
	value,
	onChange,
	canList,
}: {
	aria: Record<string, unknown>;
	value: string;
	onChange: (value: string) => void;
	canList: boolean;
}) {
	const project = useProject();
	const listId = useId();
	const secrets = useQuery({
		...apiQuery(secretsApi.list, { params: { project } }),
		enabled: canList,
	});
	return (
		<>
			<Input
				{...aria}
				className="font-mono"
				autoComplete="off"
				spellCheck={false}
				list={canList ? listId : undefined}
				value={value}
				onChange={(e) => onChange(e.target.value)}
			/>
			{canList && (
				<datalist id={listId}>
					{/* 浏览器把候选的值原样当文字显示（没法转写，#714）：名字里有要写出来的字符的不列为候选，照样可以手写。 */}
					{secrets.data?.secrets
						.filter((s) => isPlainText(s.name))
						.map((s) => (
							<option key={s.name} value={s.name} />
						))}
				</datalist>
			)}
		</>
	);
}

/** 预设编辑表单的「引用项目密钥」开关，或运行抽屉里预设密钥参数的「改用其他项目密钥」开关。 */
export function RefToggle({
	name,
	checked,
	onChange,
	label = "引用项目密钥",
}: {
	name: string;
	checked: boolean;
	onChange: (on: boolean) => void;
	label?: string;
}) {
	const id = useId();
	return (
		<div className="flex items-center gap-1.5 text-meta text-ink-subtle">
			<Checkbox
				id={id}
				aria-label={untrustedPartsPlain([untrusted(label), fixed` `, member("param.name", name)])}
				checked={checked}
				onChange={(e) => onChange(e.target.checked)}
			/>
			<label htmlFor={id}>{label}</label>
		</div>
	);
}
