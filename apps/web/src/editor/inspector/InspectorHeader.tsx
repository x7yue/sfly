import { PanelRightCloseIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { ReadOnlyBanner, useInspectorReadOnly } from "./read-only";

/**
 * 检查器的标题区：上面一行是种类和 ID（`row`）、操作按钮和收起按钮，下面是标题，再下面可以有一行补充（`detail`，包节点的类型和版本）。
 * 标题可能是节点包里的节点标题（别人写的）：这样的标题传 `UntrustedText` 组件，不要传先写成纯文字的字符串，纯文字没有方向隔离。
 */
export function Header({
	row,
	title,
	detail,
	actions,
	onCollapse,
}: {
	row: ReactNode;
	title: ReactNode;
	detail?: ReactNode;
	actions?: ReactNode;
	onCollapse(): void;
}) {
	const readOnly = useInspectorReadOnly();
	return (
		<div className="flex-none border-b border-border px-3.5 pt-3 pb-2.5">
			<div className="flex items-center gap-1.75 font-mono text-[12px] leading-[16px] text-fg-3">
				{row}
				<span className="ml-auto flex items-center">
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
			<h2 className="mt-1.5 mb-0.5 line-clamp-2 text-[16px] leading-[24px] font-medium wrap-anywhere">
				{title}
			</h2>
			{detail && (
				<p className="m-0 flex min-w-0 font-mono text-[12px] leading-[16px] text-fg-3">{detail}</p>
			)}
			{readOnly && <ReadOnlyBanner />}
		</div>
	);
}
