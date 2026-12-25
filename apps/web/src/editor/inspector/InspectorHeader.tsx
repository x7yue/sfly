import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { type IconComponent, PackageIcon, PanelRightCloseIcon } from "@/components/ui/icon";
import { ReadOnlyBanner, useInspectorReadOnly } from "./read-only";

/**
 * 检查器的标题区（#1400 切片 5，SPEC 4.2）：左边 icon 36、中间名称 16/24 500 与副行 mono 12 fg-3（种类、ID、补充），
 * 右边状态胶囊、操作按钮和收起按钮（28×28）。
 * 标题可能是节点包里的节点标题（别人写的）：这样的标题传 `UntrustedText` 组件，不要传先写成纯文字的字符串，纯文字没有方向隔离。
 */
export function Header({
	row,
	title,
	detail,
	status,
	actions,
	icon: Icon = PackageIcon,
	onCollapse,
}: {
	row: ReactNode;
	title: ReactNode;
	detail?: ReactNode;
	/** 状态胶囊（运行状态里的节点状态）；编辑模式没有。 */
	status?: ReactNode;
	actions?: ReactNode;
	icon?: IconComponent;
	onCollapse(): void;
}) {
	const readOnly = useInspectorReadOnly();
	return (
		<div className="flex-none border-b border-border px-5 pt-4 pb-2.5">
			<div className="flex items-start gap-3">
				<span
					className="grid size-9 flex-none place-items-center rounded-md bg-muted text-primary [&_svg]:size-5"
					aria-hidden
				>
					<Icon />
				</span>
				<div className="min-w-0 flex-1">
					<h2 className="m-0 line-clamp-2 text-[16px] leading-[24px] font-medium wrap-anywhere">
						{title}
					</h2>
					<p className="m-0 mt-0.5 flex min-w-0 items-center gap-1 font-mono text-[12px] leading-[16px] text-muted-foreground">
						{row}
					</p>
					{detail && (
						<div className="m-0 mt-0.5 flex min-w-0 items-center font-mono text-[12px] leading-[16px] text-muted-foreground">
							{detail}
						</div>
					)}
				</div>
				<span className="flex flex-none items-center gap-1.5">
					{status}
					{actions}
					<Button
						variant="ghost"
						size="icon-sm"
						className="size-7"
						aria-label="收起检查器"
						onClick={onCollapse}
					>
						<PanelRightCloseIcon />
					</Button>
				</span>
			</div>
			{readOnly && <ReadOnlyBanner />}
		</div>
	);
}
