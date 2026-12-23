import type { PresetView } from "@sfly/schema";
import { useId } from "react";
import { PRESET_INVALID_LABEL, TERM } from "#/lib/copy";
import { member } from "#/lib/member-fields";
import { fixed, untrusted, untrustedPartsPlain } from "#/lib/untrusted-text";
import { problemsText } from "#/presets/invalid-preset";
import { Button } from "@/components/ui/button";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { SectionTitle } from "./SectionTitle";

/** 「管理预设…」选项的值：不是预设 ID，选中它只是打开管理对话框，选择框里的选中项不变。 */
const MANAGE = "manage";

/**
 * 运行抽屉参数表单上方的运行预设选择框：「不使用预设」加上场景的各个预设（预检返回的顺序，按名称排序），最后是「管理预设…」。
 * 选中一个预设，它的预设参数预填进表单并可直接临时修改（TriggerForm）。失效的运行预设能看到但不能选，名称后面写明原因。
 * 不使用预设时标签旁有「存为预设」，选中预设并有临时修改时有「另存为预设」，把现在填的值存成新预设。
 */
export function PresetSelect({
	presets,
	value,
	hasOverrides = false,
	onChange,
	onManage,
	onSaveAs,
	selectRef,
}: {
	presets: readonly PresetView[];
	/** 选中的预设 ID；不使用预设时为 null。 */
	value: string | null;
	/** 选中预设时是否已有临时修改的参数（有修改时显示「另存为预设」）。 */
	hasOverrides?: boolean;
	onChange: (presetId: string | null) => void;
	onManage: () => void;
	onSaveAs: () => void;
	/** 管理对话框关闭后焦点回到这里。 */
	selectRef?: React.Ref<HTMLSelectElement>;
}) {
	const id = useId();
	return (
		<div className="mb-4.5">
			<SectionTitle first>
				<label htmlFor={id}>{TERM.runPreset}</label>
				{(value === null || hasOverrides) && (
					<Button
						type="button"
						variant="link"
						size="sm"
						className="ml-auto text-xs tracking-normal"
						onClick={onSaveAs}
					>
						{value === null ? "存为预设" : "另存为预设"}
					</Button>
				)}
			</SectionTitle>
			<NativeSelect
				id={id}
				ref={selectRef}
				value={value ?? ""}
				onChange={(e) =>
					e.target.value === MANAGE ? onManage() : onChange(e.target.value || null)
				}
			>
				<NativeSelectOption value="">不使用预设</NativeSelectOption>
				{presets.map((preset) => (
					<NativeSelectOption
						key={preset.id}
						value={preset.id}
						disabled={preset.status === "invalid"}
					>
						{untrustedPartsPlain([
							member("preset.name", preset.name),
							...(preset.status === "invalid"
								? [
										fixed` · `,
										untrusted(PRESET_INVALID_LABEL),
										fixed`：`,
										untrusted(problemsText(preset.problems)),
									]
								: []),
						])}
					</NativeSelectOption>
				))}
				<NativeSelectOption value={MANAGE}>管理预设…</NativeSelectOption>
			</NativeSelect>
		</div>
	);
}
