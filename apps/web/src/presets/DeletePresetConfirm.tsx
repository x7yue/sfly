import { type PresetView, presetsApi } from "@sfly/schema";
import { useMutation } from "@tanstack/react-query";
import { MemberText } from "#/components/untrusted-text";
import { callApi } from "#/lib/api";
import { errorText } from "#/lib/format";
import { member } from "#/lib/member-fields";
import { fixed, type TextPart } from "#/lib/untrusted-text";
import { Button } from "@/components/ui/button";
import {
	DialogBody,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { FormAlert } from "@/components/ui/form-field";
import { useInvalidatePresets } from "./invalidate";

/** 删除运行预设的确认。管理对话框里的一屏；已有运行上记下的预设名不受影响。 */
export function DeletePresetConfirm({
	orchestrationId,
	preset,
	onCancel,
	onDeleted,
}: {
	orchestrationId: string;
	preset: PresetView;
	onCancel: () => void;
	/** 删除成功以后回到列表；`receipt` 是写在列表上的结果。 */
	onDeleted: (receipt: TextPart[]) => void;
}) {
	const invalidate = useInvalidatePresets();
	const remove = useMutation({
		mutationFn: () =>
			callApi(presetsApi.remove, { params: { id: orchestrationId, presetId: preset.id } }),
		onSuccess: async () => {
			await invalidate();
			onDeleted([fixed`已删除运行预设「`, member("preset.name", preset.name), fixed`」`]);
		},
	});
	return (
		<>
			<DialogHeader>
				<DialogTitle>
					删除运行预设「
					<MemberText field="preset.name" text={preset.name} />
					」？
				</DialogTitle>
				<DialogDescription>
					删除后不能恢复，触发运行时也选不到它。已有运行上记下的预设名不受影响。
				</DialogDescription>
			</DialogHeader>
			<DialogBody>
				{remove.isError && <FormAlert>删除失败：{errorText(remove.error)}</FormAlert>}
			</DialogBody>
			<DialogFooter>
				<Button variant="ghost" autoFocus onClick={onCancel}>
					取消
				</Button>
				<Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
					删除
				</Button>
			</DialogFooter>
		</>
	);
}
