import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "#/lib/cn";

/**
 * 按钮（shadcn/ui base-nova 风格，docs/DESIGN-SYSTEM.md §5 + vibedesign 001 / 028）。
 * - `primary` 主操作：--primary 实底 + --primary-foreground，每屏最多一次；1px 顶边内高光 + 按压下沉 1px。
 * - 默认（secondary）中性按钮：--secondary 底 + --border-strong 描边 + 前景字，同样有顶边高光与按压回馈。
 * - `ghost` 用于工具栏和次要操作；`danger` 危险操作为透明底 + danger 描边 + danger 文字（不用实心红）；`link`。
 * - 禁用态用 disabled-bg / disabled-fg 两个 token（边框回退到默认 border），不用整块 opacity。
 * - 尺寸只留 4px 倍数：`sm` 32（h-8 px-3 12/16）、默认 36（h-9 px-4 14/20）、`lg` 40（h-10 rounded-lg px-4）、
 *   `icon` 32×32、`icon-sm` 28×28（工具条 / 关闭钮）。
 * - 图标 16（size-4），间距 gap-2。
 * - 焦点环来自 app.css 的全局 :focus-visible（2px ring，offset 2），这里不覆盖。
 */
const buttonVariants = cva(
	"inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-md border font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow,translate] duration-(--dur-1) select-none disabled:cursor-not-allowed disabled:border-border disabled:bg-disabled-bg disabled:text-disabled-fg disabled:shadow-none disabled:translate-y-0 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
	{
		variants: {
			variant: {
				default:
					"edge-top border-border-strong bg-secondary text-foreground hover:bg-muted active:not-disabled:edge-pressed active:not-disabled:translate-y-px aria-expanded:border-border-strong aria-expanded:bg-muted",
				primary:
					"edge-top border-primary bg-primary text-primary-foreground hover:bg-primary/85 active:not-disabled:edge-pressed active:not-disabled:translate-y-px active:not-disabled:border-primary active:not-disabled:bg-primary disabled:border-border",
				ghost:
					"border-transparent bg-transparent text-ink-subtle hover:bg-accent hover:text-foreground active:not-disabled:bg-muted active:not-disabled:text-foreground aria-expanded:bg-secondary aria-expanded:text-foreground disabled:border-transparent",
				danger:
					"border-danger bg-transparent text-danger hover:bg-danger-bg active:not-disabled:border-danger active:not-disabled:translate-y-px disabled:border-border",
				link: "h-auto! border-transparent bg-transparent p-0! text-foreground underline underline-offset-2 hover:text-primary active:not-disabled:text-ink-subtle disabled:border-transparent disabled:bg-transparent",
			},
			size: {
				default: "h-9 px-4 text-body",
				sm: "h-8 px-3 text-caption [&_svg:not([class*='size-'])]:size-4",
				lg: "h-10 rounded-lg px-4 text-body",
				icon: "size-8 [&_svg:not([class*='size-'])]:size-4",
				"icon-sm": "size-7 [&_svg:not([class*='size-'])]:size-4",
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
