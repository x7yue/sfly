import type { FeishuBotView } from "@sfly/schema";
import { memberPlain } from "#/lib/member-fields";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import type { FieldControl } from "./fields";

/**
 * 选择一个已登记的飞书机器人（ADR 0020）：值不是已登记的机器人时仍保留在列表里，标出「未登记」。
 * 用于「飞书机器人」类型的输入。选项是纯文字，名称按字段表写出看不见的字符（`memberPlain`，#714）；值用原值。
 */
export function FeishuBotSelect({
	control,
	invalid,
	label,
	value,
	bots,
	emptyLabel,
	onChange,
}: {
	control?: FieldControl;
	invalid?: boolean;
	label: string;
	value: string | undefined;
	bots: readonly FeishuBotView[];
	emptyLabel: string;
	onChange(value: string | undefined): void;
}) {
	return (
		<NativeSelect
			{...control}
			aria-label={label}
			aria-invalid={invalid || control?.["aria-invalid"]}
			value={value ?? ""}
			onChange={(e) => onChange(e.target.value || undefined)}
		>
			<NativeSelectOption value="">{emptyLabel}</NativeSelectOption>
			{bots.map((b) => (
				<NativeSelectOption key={b.name} value={b.name}>
					{memberPlain("feishu_bot.name", b.name)}
				</NativeSelectOption>
			))}
			{value && !bots.some((b) => b.name === value) && (
				<NativeSelectOption value={value}>
					{memberPlain("feishu_bot.name", value)}（未登记）
				</NativeSelectOption>
			)}
		</NativeSelect>
	);
}
