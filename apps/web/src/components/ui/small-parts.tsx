import { StatusDot } from "#/components/status";
import { cn } from "#/lib/cn";

/**
 * 小件（SPEC 5.4 / 5.7）：
 * - KindChip / Tag：高 24（h-6）· r-sm 4 · padding 0 8（px-2）· 12/16 400；未选 secondary + border + ink-subtle；选中 selection + primary。
 * - FilterChip：高 32（h-8）r-md 8；开 selection + 边 primary + 13/20 500 primary + 计数 mono 12 primary；
 *   关 secondary + border + ink-subtle 400 + 计数 muted-foreground；padding 12（px-3）。
 * - VersionTag：高 24 r-sm 4 · 12/16 500 ·「草稿」selection + primary ·「已发布」secondary + border + ink-subtle。
 * - Notice：48 高（min-h-12）r-lg 16 · secondary + border · icon 16 primary · 文本 13/20 ink-subtle。
 * 强调与状态文字写 `text-(--primary)` / `text-(--ok)` 这类 CSS 变量写法：强调色不得直接当文字色，状态色文字类只允许出现在 components/status.tsx。
 */
export function KindChip({
	selected = false,
	children,
	className,
	...props
}: React.ComponentProps<"span"> & { selected?: boolean }) {
	return (
		<span
			data-slot="kind-chip"
			data-selected={selected || undefined}
			className={cn(
				"inline-flex h-6 flex-none items-center rounded-sm border px-2 text-caption whitespace-nowrap",
				selected
					? "border-transparent bg-selection text-(--primary)"
					: "border-border bg-secondary text-ink-subtle",
				className,
			)}
			{...props}
		>
			{children}
		</span>
	);
}

export type VersionTagState = "draft" | "published";

export function VersionTag({
	state,
	children,
	className,
}: {
	state: VersionTagState;
	children?: React.ReactNode;
	className?: string;
}) {
	return (
		<span
			data-slot="version-tag"
			data-state={state}
			className={cn(
				"inline-flex h-6 flex-none items-center rounded-sm px-2 text-caption font-medium whitespace-nowrap",
				state === "draft"
					? "bg-selection text-(--primary)"
					: "border border-border bg-secondary text-ink-subtle",
				className,
			)}
		>
			{children ?? (state === "draft" ? "草稿" : "已发布")}
		</span>
	);
}

export function FilterChip({
	pressed,
	count,
	children,
	onClick,
	className,
}: {
	pressed: boolean;
	count?: number;
	children: React.ReactNode;
	onClick?: () => void;
	className?: string;
}) {
	return (
		<button
			type="button"
			data-slot="filter-chip"
			aria-pressed={pressed}
			onClick={onClick}
			className={cn(
				"inline-flex h-8 cursor-pointer items-center gap-2 rounded-md border px-3 text-meta whitespace-nowrap transition-colors",
				pressed
					? "border-primary bg-selection font-medium text-(--primary)"
					: "border-border bg-secondary text-ink-subtle hover:bg-muted hover:text-foreground",
				className,
			)}
		>
			{children}
			{count !== undefined && (
				<span
					className={cn(
						"font-mono text-mono-sm",
						pressed ? "text-(--primary)" : "text-muted-foreground",
					)}
				>
					{count}
				</span>
			)}
		</button>
	);
}

export function Notice({
	icon,
	children,
	className,
}: {
	icon?: React.ReactNode;
	children: React.ReactNode;
	className?: string;
}) {
	return (
		<div
			data-slot="notice"
			className={cn(
				"flex min-h-12 items-center gap-3 rounded-lg border border-border bg-secondary px-4 text-meta text-ink-subtle [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-(--primary)",
				className,
			)}
		>
			{icon}
			<span className="min-w-0 flex-1">{children}</span>
		</div>
	);
}

const AVATAR_TONE = {
	accent: "bg-selection text-(--primary)",
	ok: "bg-ok-bg text-(--ok)",
	warn: "bg-warn-bg text-(--warn)",
} as const;

export type AvatarTone = keyof typeof AVATAR_TONE;

export interface AvatarItem {
	name: string;
	tone?: AvatarTone;
}

/** 头像（docs/DESIGN-SYSTEM.md §5）：28 / 32 圆（rounded-full）· 2px secondary 描边 · 单字 12/16 600；侧栏用户头像 28。 */
export function Avatar({
	name,
	tone = "accent",
	size = 28,
	className,
}: {
	name: string;
	tone?: AvatarTone;
	size?: 28 | 32;
	className?: string;
}) {
	return (
		<span
			data-slot="avatar"
			title={name}
			className={cn(
				"inline-grid flex-none place-items-center rounded-full border-2 border-secondary text-caption font-semibold select-none",
				size === 32 ? "size-8" : "size-7",
				AVATAR_TONE[tone],
				className,
			)}
		>
			{Array.from(name.trim())[0]?.toUpperCase() ?? "?"}
		</span>
	);
}

/**
 * 叠放头像：叠 −4（-ml-1，28 与 32 一致），多于 max 个时最后显示「+N」计数（muted / ink-subtle）。
 */
export function AvatarStack({
	items,
	max = 4,
	size = 28,
	className,
}: {
	items: readonly AvatarItem[];
	max?: number;
	size?: 28 | 32;
	className?: string;
}) {
	const shown = items.slice(0, max);
	const extra = items.length - shown.length;
	const overlap = "-ml-1";
	return (
		<span data-slot="avatar-stack" className={cn("inline-flex items-center", className)}>
			{shown.map((it, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: 同名成员叠放时名字可重复，位置才是标识
				<span key={`${it.name}-${i}`} className={cn("rounded-full", i > 0 && overlap)}>
					<Avatar name={it.name} tone={it.tone} size={size} />
				</span>
			))}
			{extra > 0 && (
				<span
					data-slot="avatar-extra"
					className={cn(
						"inline-grid flex-none place-items-center rounded-full border-2 border-secondary bg-muted text-caption font-semibold text-ink-subtle",
						size === 32 ? "size-8" : "size-7",
						shown.length > 0 && overlap,
					)}
				>
					+{extra}
				</span>
			)}
		</span>
	);
}

/** 离线标记：中性胶囊 + skipped 点（SPEC 5.5：「离线」不借 danger）。 */
export function OfflineBadge({ className }: { className?: string }) {
	return (
		<span
			data-slot="offline-badge"
			className={cn(
				"inline-flex h-6 items-center gap-2 rounded-full border border-border bg-secondary pr-3 pl-2 text-caption font-medium text-ink-subtle",
				className,
			)}
		>
			<StatusDot kind="skipped" size="sm" />
			离线
		</span>
	);
}
