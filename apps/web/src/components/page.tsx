import { UntrustedText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import {
	type KeyLabel,
	type OperationKey,
	operationKey,
	type ShortcutId,
	shortcutKeys,
} from "#/lib/shortcuts";
import { titleTracking } from "#/lib/typography";
import { Kbd } from "@/components/ui/kbd";

/**
 * 外壳内页面的版式组件（docs/DESIGN-SYSTEM.md §3.4：内容满宽，不再有 max-w-[1360px]）。页面结构：
 *
 *   <Page>
 *     <PageHeader title="Agent 管理" count={6} actions={<Button variant="ghost">…</Button>} />
 *     <Panel>…表格…</Panel>
 *   </Page>
 *
 * 页面内容宽度跟随外壳主画板（1920×1080 下 1644 宽），列表 / 表格 / 工作台充分利用；阅读型内容（开发文档正文）自己限宽。
 */

/** 主画板内的统一页面内边距：左右 24（px-6），上下 24（py-6）；不再居中限宽。 */
export function Page({ className, ...props }: React.ComponentProps<"div">) {
	return <div className={cn("w-full px-6 py-6", className)} {...props} />;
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
	/** 右侧操作；主操作每屏最多一个。 */
	actions?: React.ReactNode;
}) {
	return (
		// 至少一个默认按钮高（h-9 = 36）：有没有右侧按钮，标题都在同一位置
		<div className="mb-4 flex min-h-9 items-center gap-3">
			{/* focus-recovery 的兜底落点 */}
			<h1 tabIndex={-1} className={cn("m-0 text-title", titleTracking(title))}>
				{untrustedTitle ? <UntrustedText text={title} /> : title}
			</h1>
			{count !== undefined && (
				<span className={cn("font-mono text-mono", countClassName ?? "text-muted-foreground")}>
					{count}
				</span>
			)}
			{description && <span className="text-meta text-muted-foreground">{description}</span>}
			<span className="flex-1" />
			{actions}
		</div>
	);
}

/**
 * 面板（docs/DESIGN-SYSTEM.md §3.3 同心阶梯 r-lg 16）。圆角用 overflow: clip 裁：它不是滚动容器，里面的表头可以吸在页面主区域的顶端
 * （`Table` 的表头是 sticky）。面板内边距 0（表格自己管）；内层卡片 r-md 8（16 − 8 = 8 ✓）。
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
		<span className={cn("inline-flex items-center gap-1", className)}>
			{chords.map((chord, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: 同一快捷键里可能有重复的键
				<span key={i} className="inline-flex items-center gap-1">
					{i > 0 && <span className="px-1 text-caption text-muted-foreground">然后</span>}
					{chord.map((k, j) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: 同上
						<Kbd key={j}>{k}</Kbd>
					))}
				</span>
			))}
		</span>
	);
}
