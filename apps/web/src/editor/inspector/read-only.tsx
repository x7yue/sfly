import { createContext, useContext } from "react";
import { EyeIcon } from "@/components/ui/icon";

/**
 * 01-C 只读快照（#1402 切片 2）：检查器只读上下文。只读时标题区下加只读模式说明横幅，
 * 字段控件带原生 `disabled` 与 `aria-disabled="true"`（不进入 Tab 顺序）；页签仍可切换只读浏览。
 */
const ReadOnlyContext = createContext(false);

export const InspectorReadOnlyProvider = ReadOnlyContext.Provider;

export function useInspectorReadOnly(): boolean {
	return useContext(ReadOnlyContext);
}

/** 只读模式说明横幅（01-C：头下 360×36，raised + border，eye 14 + 文案 13/18 fg-2）。 */
export function ReadOnlyBanner() {
	return (
		<div
			data-slot="readonly-banner"
			className="mt-2 flex h-9 flex-none items-center gap-1.5 rounded-md border border-border bg-secondary px-2.5 text-[13px] leading-[18px] text-ink-subtle"
		>
			<EyeIcon className="size-4 flex-none text-muted-foreground" />
			<span>只读模式 — 切换到「编辑」后可修改运行配置</span>
		</div>
	);
}
