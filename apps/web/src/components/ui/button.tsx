import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "#/lib/cn";

/**
 * 按钮（SPEC 5.2，docs/design/iris/M4-spec/SPEC.md；shadcn/ui base-nova 拉取后按设计体系改写）。
 * - `primary` 主操作：accent 实底 + accent-fg，每屏最多一次。
 * - 默认（secondary）中性按钮：raised 底 + border-strong 描边 + fg-1；`ghost` 用于工具栏和次要操作。
 * - `danger` 危险操作：透明底 + danger 描边 + danger 文字，hover `danger-bg`；**不用实心红**（不再有 `danger-solid`）。
 * - 禁用态用 disabled-bg / disabled-fg / disabled-border 三个 token，不用整块 opacity。
 * - 尺寸：默认 36（r-md 10，14/22 500，图标 15）；`sm` 30（r-sm 8，12/16 500）；`lg` 40（r-lg 12）；
 *   `icon` 32×32（r-sm，图标 16）；`icon-sm` 28×28（工具条 / 关闭钮，图标 15）。
 * 焦点环来自 app.css 的全局 :focus-visible（2px focus，offset 2），这里不覆盖。
 */
const buttonVariants = cva(
	"inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md border font-medium whitespace-nowrap transition-colors select-none disabled:cursor-not-allowed disabled:border-border disabled:bg-disabled-bg disabled:text-disabled-fg [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.75",
	{
		variants: {
			variant: {
				default:
					"border-border-strong bg-secondary text-foreground hover:bg-muted active:not-disabled:bg-card aria-expanded:bg-muted",
				primary:
					"border-primary bg-primary text-primary-foreground hover:bg-primary/85 active:not-disabled:border-primary active:not-disabled:bg-primary disabled:border-border",
				ghost:
					"border-transparent bg-transparent text-ink-subtle hover:bg-accent hover:text-foreground active:not-disabled:bg-muted aria-expanded:bg-secondary aria-expanded:text-foreground disabled:border-transparent",
				danger:
					"border-danger bg-transparent text-danger hover:bg-danger-bg active:not-disabled:border-danger disabled:border-border",
				link: "h-auto! border-transparent bg-transparent p-0! text-foreground underline underline-offset-2 hover:text-primary active:not-disabled:text-ink-subtle disabled:border-transparent disabled:bg-transparent",
			},
			size: {
				default: "h-9 px-3.5 text-body",
				sm: "h-7.5 px-3 text-caption [&_svg:not([class*='size-'])]:size-3.5",
				lg: "h-10 rounded-lg px-4 text-body",
				icon: "size-8 [&_svg:not([class*='size-'])]:size-4",
				"icon-sm": "size-7 [&_svg:not([class*='size-'])]:size-3.75",
			},
		},
		defaultVariants: {
			variant: "default",
			size: "default",
		},
	},
);

function Button({
	className,
	variant = "default",
	size = "default",
	...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
	return (
		<ButtonPrimitive
			data-slot="button"
			data-variant={variant}
			className={cn(buttonVariants({ variant, size, className }))}
			{...props}
		/>
	);
}

export { Button, buttonVariants };
