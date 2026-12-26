import { cn } from "#/lib/cn";

/**
 * 分段选择（shadcn base-nova 风格，docs/DESIGN-SYSTEM.md §5 + vibedesign 028）：一组互斥的按钮（fieldset，role=group），当前项用 aria-pressed 表示。
 * 高 32（h-8）· r-md 8 · 底 --secondary · 边 --border · 内缩 4（p-1）；激活块 h-6（24）· r-sm 4 · --selection 底 · 字 --foreground 400。
 * 选中只换底色与文字色，不改字重——切换时选项不跳宽（028）。激活项 1px 内描边用 --border-strong，不加阴影。
 * 用于筛选（全部 / 运行中 / 失败…）和视图切换；只有图标的选项必须给 label 作为 aria-label。
 */
export interface SegmentedOption<V extends string> {
	value: V;
	label: string;
	/** 只显示图标时传入，label 作为 aria-label。 */
	icon?: React.ReactNode;
}

export function Segmented<V extends string>({
	label,
	value,
	onChange,
	options,
	className,
}: {
	/** 整组的名称（role=group 的 aria-label）。 */
	label: string;
	value: V;
	onChange: (value: V) => void;
	options: readonly SegmentedOption<V>[];
	className?: string;
}) {
	return (
		<fieldset
			data-slot="segmented"
			aria-label={label}
			className={cn(
				"inline-flex h-8 items-center gap-1 rounded-md border border-border bg-secondary p-1",
				className,
			)}
		>
			{options.map((o) => (
				<button
					key={o.value}
					type="button"
					aria-pressed={o.value === value}
					aria-label={o.icon ? o.label : undefined}
					title={o.icon ? o.label : undefined}
					onClick={() => onChange(o.value)}
					className="inline-flex h-6 min-w-14 cursor-pointer items-center justify-center gap-1 rounded-sm px-3 text-meta text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:text-disabled-fg aria-pressed:bg-selection aria-pressed:text-foreground aria-pressed:hover:text-foreground [&_svg]:size-4"
				>
					{o.icon ?? o.label}
				</button>
			))}
		</fieldset>
	);
}
