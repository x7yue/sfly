import { cn } from "cn";
import { STATUS, type StatusKind } from "#/components/status";
import type { NodeDecoration } from "./context";
import { ZOOM_TEXT_12 } from "./zoom-text";

type Mark = NonNullable<NodeDecoration["mark"]>;

const MARK_LINE: Record<Mark, string> = {
	added: "border-ok-line",
	changed: "border-warn-line",
	removed: "border-danger-line",
};

/**
 * 版本对比的差异标记（#813）：贴在卡片上边线外左侧的胶囊，写「新增」「删除」「修改」。字号随语义缩放放大，
 * 任何缩放比例下屏幕上都是 12px，看全图时也认得出哪些节点改了（卡片右上角的小字在缩小视图里会隐藏）。
 * 只靠文字区分三种，不只靠颜色。
 */
export function DiffMark({ mark, kind, label }: { mark: Mark; kind: StatusKind; label: string }) {
	return (
		<span
			data-diff-mark={mark}
			className={cn(
				"absolute bottom-[calc(100%-1px)] left-5 rounded-md border bg-raised-2 px-1.5 font-sans leading-[1.4] font-medium whitespace-nowrap",
				MARK_LINE[mark],
				STATUS[kind].text,
				ZOOM_TEXT_12,
			)}
		>
			{label}
		</span>
	);
}
