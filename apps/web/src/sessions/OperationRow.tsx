import { APPROVABLE_KIND_LABELS } from "@sfly/schema";
import { ShieldAlertIcon } from "lucide-react";
import { StatusPill } from "#/components/status";
import { UntrustedText } from "#/components/untrusted-text";
import { SESSION } from "#/lib/copy";
import { PlatformRecord } from "./PlatformRecord";
import { OPERATION_RECORD_STATUS } from "./pending-operations";
import type { OperationItem } from "./timeline";

/**
 * 时间线上待批准的操作的一次变化（`operation` 事件，#496）：「待批准的操作：改动勾选范围以外的场景」加状态（等人批准、执行成功、已拒绝……），
 * 失败、作废、失效的在下面一行写原因。新建的那一行写「等人批准」、用中性的形状（`OPERATION_RECORD_STATUS`），处理过之后改写「已提交」
 * （处理的结果是后面另一行，#1084）：时间线是经过，
 * 要不要人处理看右栏的卡片。和运行、场景版本一样是平台记录（控制面写的，`PlatformRecord` 的外框）：助手在越权之后、批准之后
 * 接着做什么，时间线上看得出它是在哪一刻撞上、哪一刻被批准的。卡片（原请求、谁发起、批准和拒绝的按钮）在右栏（`PendingOperations`），
 * 这一行不重复。原因是控制面写的，里面可能拼着原请求的响应里的说明，按别人写的文字显示。
 */
export function OperationRow({
	item,
	resolved = false,
}: {
	item: OperationItem;
	/** 这条操作后来处理过了（时间线上后面有它处理的结果，`operationLinks`，#1084）：新建的那一行不再写「等人批准」。 */
	resolved?: boolean;
}) {
	const status =
		item.status === "pending" && resolved
			? { kind: "pending" as const, text: SESSION.operations.recordSubmitted }
			: OPERATION_RECORD_STATUS[item.status];
	return (
		<PlatformRecord
			rowKey={item.key}
			testId="record-operation"
			kind="operation"
			turn={item.turn}
			at={item.at}
			attributes={{ "data-status": item.status, "data-operation": item.operationId }}
			body={
				item.outcome !== null && (
					<p
						data-testid="record-operation-outcome"
						className="m-0 px-3 pb-1.5 text-xs wrap-anywhere text-fg-3"
					>
						{SESSION.operations.outcome}
						<UntrustedText text={item.outcome} />
					</p>
				)
			}
		>
			<ShieldAlertIcon aria-hidden className="size-3.5 flex-none text-fg-3" />
			<span className="min-w-0 flex-1 wrap-anywhere text-fg-1">
				{SESSION.operations.record(APPROVABLE_KIND_LABELS[item.operationKind])}
			</span>
			<StatusPill kind={status.kind} className="flex-none">
				{status.text}
			</StatusPill>
		</PlatformRecord>
	);
}
