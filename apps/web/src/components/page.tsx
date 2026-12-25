import { CheckIcon, CopyIcon } from "lucide-react";
import { useState } from "react";
import { UntrustedText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { MESSAGE } from "#/lib/copy";
import {
	type KeyLabel,
	type OperationKey,
	operationKey,
	type ShortcutId,
	shortcutKeys,
} from "#/lib/shortcuts";
import { titleTracking } from "#/lib/typography";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { writeClipboard } from "./feedback/clipboard";
import { notify } from "./feedback/notify";

/**
 * 外壳内页面的版式组件。页面结构：
 *
 *   <Page>
 *     <PageHeader title="Agent 管理" count={6} actions={<Button variant="ghost">…</Button>} />
 *     <Panel>…表格…</Panel>
 *   </Page>
 */

/**
 * 外壳内页面的内容容器（Iris SPEC 第 4.3 节）：内容区从侧栏右侧 12px 起，内边距 28px 32px，最大宽度 1360 居中
 * （1440 宽下内容宽 1092）。需要限制阅读宽度的内容（文档正文）自己设宽度。
 */
export function Page({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div className={cn("mx-auto w-full max-w-[1360px] px-8 pt-7 pb-15", className)} {...props} />
	);
}

export function PageHeader({
	title,
	untrustedTitle = false,
	count,
	countClassName,
	description,
	actions,
}: {
	title: string;
	/** 标题是别人写的、不保证内容的文字（版本历史里的场景名）：方向隔离，看不见的字符写出来。 */
	untrustedTitle?: boolean;
	/** 标题旁的数量（等宽、三级文字）。 */
	count?: number;
	/** 数量的文字色（缺省三级文字）：标题旁的数量或说明是页面要读的信息时（令牌页的项目名）换亮一档。 */
	countClassName?: string;
	description?: React.ReactNode;
	/** 右侧操作；白色主操作每屏最多一个。 */
	actions?: React.ReactNode;
}) {
	return (
		// 至少一个默认按钮高（h-9 = 36）：有没有右侧按钮，标题都在同一位置
		<div className="mb-3.5 flex min-h-9 items-center gap-2.5">
			{/* focus-recovery 的兜底落点 */}
			<h1 tabIndex={-1} className={cn("m-0 text-title", titleTracking(title))}>
				{untrustedTitle ? <UntrustedText text={title} /> : title}
			</h1>
			{count !== undefined && (
				<span className={cn("font-mono text-mono", countClassName ?? "text-muted-foreground")}>{count}</span>
			)}
			{description && <span className="text-meta text-muted-foreground">{description}</span>}
			<span className="flex-1" />
			{actions}
		</div>
	);
}

/**
 * 面板。圆角用 overflow: clip 裁：它不是滚动容器，里面的表头可以吸在页面主区域的顶端（`Table` 的表头是 sticky）。
 */
export function Panel({ className, ...props }: React.ComponentProps<"section">) {
	return (
		<section
			className={cn("overflow-clip rounded-lg border border-border bg-card", className)}
			{...props}
		/>
	);
}

/**
 * 小节标题，右侧延伸一条分隔线。默认 h3（面板内，上面有面板的 h2）；直接放在页面标题（h1）下时传 `level={2}`，
 * 标题层级不跳级。
 */
export function SectionHeading({
	className,
	level = 3,
	...props
}: React.ComponentProps<"h3"> & { level?: 2 | 3 }) {
	const Heading = level === 2 ? "h2" : "h3";
	return (
		<Heading
			className={cn(
				"mt-4 mb-2 flex items-center gap-2 text-caption font-medium text-muted-foreground after:h-px after:flex-1 after:bg-border",
				className,
			)}
			{...props}
		/>
	);
}

/**
 * 快捷键的按键显示，`shortcut` 是注册表 id：`Ctrl+K` → <kbd>Ctrl</kbd><kbd>K</kbd>（同时按，紧挨着）；
 * `G D` → <kbd>G</kbd> 然后 <kbd>D</kbd>（依次按，中间写明「然后」）。
 */
export function Keys({ shortcut, className }: { shortcut: ShortcutId; className?: string }) {
	return <KeyChords chords={shortcutKeys(shortcut)} className={className} />;
}

/** 操作说明里的按键（命令面板底部的「↑ ↓ 选择」）：不是快捷键，见 OperationKey。快捷键用 Keys。 */
export function KeyHint({ keys, className }: { keys: OperationKey; className?: string }) {
	return <KeyChords chords={[[operationKey(keys)]]} className={className} />;
}

function KeyChords({ chords, className }: { chords: KeyLabel[][]; className?: string }) {
	return (
		<span className={cn("inline-flex items-center gap-0.75", className)}>
			{chords.map((chord, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: 同一快捷键里可能有重复的键
				<span key={i} className="inline-flex items-center gap-0.75">
					{i > 0 && <span className="px-0.5 text-caption text-muted-foreground">然后</span>}
					{chord.map((k, j) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: 同上
						<Kbd key={j}>{k}</Kbd>
					))}
				</span>
			))}
		</span>
	);
}

/**
 * 命令 / 代码片段，右上角可以复制。`wrap`：给人读的整段文字（复制给 AI 编程助手的提示词），自动换行、用正文字体；
 * 命令和代码保持不换行、横向滚动，复制出来与看到的一致。
 */
export function CodeBlock({
	code,
	className,
	wrap = false,
}: {
	code: string;
	className?: string;
	/**
	 * 放不下时折行：`true` 是给说明文字用的（无衬线、按词折行）；`"mono"` 保持等宽字体，用在一整行的命令上
	 * （安装命令一行就有一百多个字符，横向滚动会让人看不见命令的后半截和最右边的复制按钮下面压着的字，
	 * 折行之后命令是完整的、复制的仍然是一行）。
	 */
	wrap?: boolean | "mono";
}) {
	const [copied, setCopied] = useState(false);
	return (
		<div
			data-slot="code-block"
			className={cn("relative rounded-lg border border-border bg-surface-inset", className)}
		>
			<pre
				className={cn(
					"m-0 px-3 py-2.5 pr-11 text-left",
					wrap === "mono"
						? "font-mono text-mono whitespace-pre-wrap text-ink-subtle [overflow-wrap:anywhere]"
						: wrap
							? "font-sans text-body break-words whitespace-pre-wrap text-foreground"
							: "overflow-x-auto font-mono text-mono whitespace-pre text-ink-subtle",
				)}
			>
				{code}
			</pre>
			<Button
				variant="ghost"
				size="icon-sm"
				aria-label="复制"
				className="absolute top-1.5 right-1.5"
				onClick={() =>
					writeClipboard(code, () => {
						setCopied(true);
						notify.success(MESSAGE.copied);
						setTimeout(() => setCopied(false), 1500);
					})
				}
			>
				{copied ? <CheckIcon /> : <CopyIcon />}
			</Button>
		</div>
	);
}
