import { Button } from "@/components/ui/button";
import { ChevronRightIcon } from "@/components/ui/icon";
import { Truncate } from "@/components/ui/truncate";

/** 运行监控图表工作区里一个分组的外框（节点的图表组、平台自带图表共用）。 */

/**
 * 分组的外框：标题行（展开按钮、备注图标、其余信息、尝试选择与「只看」）和展开后的内容。
 * 展开按钮里是 `title`（`titleText` 是它的全文：里面的名字被截断时，悬停或聚焦展开按钮就显示）；
 * 备注图标是自己的按钮，不能嵌在展开按钮里，所以放在按钮后面，标题行其余的信息（`header`）点了也展开或收起。
 */
export function GroupShell({
	groupKey,
	label,
	selected,
	open,
	onToggle,
	title,
	titleText,
	note,
	header,
	attempts,
	only,
	children,
}: {
	groupKey: string;
	label: string;
	selected?: boolean;
	open: boolean;
	onToggle: (open: boolean) => void;
	title: React.ReactNode;
	titleText: string;
	note?: React.ReactNode;
	header: React.ReactNode;
	attempts?: React.ReactNode;
	only?: React.ReactNode;
	children: React.ReactNode;
}) {
	return (
		<section
			aria-label={label}
			data-group={groupKey}
			data-selected={selected || undefined}
			className="mb-2 rounded-lg border border-border bg-card data-selected:border-primary"
		>
			<div className="flex items-center gap-2 py-1 pr-2">
				<Truncate
					label={titleText}
					render={
						<Button
							variant="ghost"
							size="sm"
							aria-expanded={open}
							onClick={() => onToggle(!open)}
							className="flex h-8 min-w-0 items-center justify-start gap-2 rounded-md px-3 text-left text-body font-normal whitespace-nowrap"
						/>
					}
				>
					<span className="grid w-4 flex-none place-items-center text-muted-foreground">
						<ChevronRightIcon
							className="size-4 transition-[rotate] duration-(--dur-3) ease-out motion-reduce:transition-none"
							style={{ rotate: open ? "90deg" : "0deg" }}
						/>
					</span>
					{title}
				</Truncate>
				{note}
				{/* biome-ignore lint/a11y/noStaticElementInteractions: 只是把点击区扩大到整行，键盘用左边的展开按钮 */}
				{/* biome-ignore lint/a11y/useKeyWithClickEvents: 同上 */}
				<div
					onClick={() => onToggle(!open)}
					className="flex h-8 min-w-0 flex-1 items-center gap-2 overflow-hidden text-body whitespace-nowrap"
				>
					{header}
				</div>
				{/* 右侧两栏的位置固定（没有尝试选择器、没有「只看」时留空），各组的右侧信息竖着对齐 */}
				<div className="flex flex-none items-center gap-2">
					<div className="w-42">{attempts}</div>
					<div className="w-11">{only}</div>
				</div>
			</div>
			{open && children}
		</section>
	);
}

/** 组标题右侧两栏的宽度固定：几张图表、在哪台 Agent 上，各组竖着对齐。 */
export const GROUP_COUNT = "w-16 flex-none text-right text-meta text-muted-foreground";
export const GROUP_AGENT =
	"w-28 flex-none truncate text-right font-mono text-mono-sm text-muted-foreground";
