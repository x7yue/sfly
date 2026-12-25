import type { Ref } from "react";
import { TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { PanelTab } from "./run-link";

const TRIGGER =
	"relative -mb-0 h-full gap-0 border-b-0 px-3 pt-0 pb-0 text-muted-foreground data-active:border-transparent data-active:text-foreground data-active:after:absolute data-active:after:right-2 data-active:after:bottom-0 data-active:after:left-2 data-active:after:h-0.5 data-active:after:bg-primary";

/**
 * 底部面板的一个页签。`blocked`：这个页签只对一个节点有意义、现在没有选中节点（#1060）——不可点（`aria-disabled`，
 * 键盘仍能聚焦到它，悬停和聚焦都给出原因；点了不切，范围的状态机也不切），文字退到 40%。
 * `count` 是页签名后面的小数字（「动作 229」），`countLabel` 是带上它的读屏名称。
 */
export function PanelTabTrigger({
	value,
	label,
	blocked,
	count,
	countLabel,
	ref,
}: {
	value: PanelTab;
	label: string;
	blocked: boolean;
	count?: string | undefined;
	countLabel?: string | undefined;
	ref?: Ref<HTMLButtonElement> | undefined;
}) {
	const trigger = (
		<TabsTrigger
			value={value}
			ref={ref}
			aria-disabled={blocked || undefined}
			aria-label={countLabel}
			className={`${TRIGGER} aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:text-muted-foreground`}
		>
			{label}
			{count !== undefined && (
				<span aria-hidden className="ml-1 font-mono text-mono-sm text-muted-foreground">
					{count}
				</span>
			)}
		</TabsTrigger>
	);
	if (!blocked) return trigger;
	return (
		<Tooltip>
			<TooltipTrigger render={trigger} />
			<TooltipContent>先在时间线上选中一个节点，再看它的{label}</TooltipContent>
		</Tooltip>
	);
}
