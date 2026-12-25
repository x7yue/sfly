import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import { cn } from "#/lib/cn";

/**
 * 页签（shadcn base-nova 风格，docs/DESIGN-SYSTEM.md §5 + vibedesign 028）：高 40（h-10）；激活 14/20 --foreground + 2px --primary 下划线（rounded-full 端点）；
 * 未激活 13/20 --muted-foreground；相邻 tab 间距 32（gap-x-8），每个 tab 左右 12（px-3），下划线 inset-x-2。
 * 激活态不换字重（028：只换颜色与下划线），切换时标签不跳宽。禁用只退文字色到 disabled-fg，不降整块不透明度。
 */
function Tabs({ className, ...props }: TabsPrimitive.Root.Props) {
	return (
		<TabsPrimitive.Root data-slot="tabs" className={cn("flex flex-col", className)} {...props} />
	);
}

function TabsList({ className, ...props }: TabsPrimitive.List.Props) {
	return (
		<TabsPrimitive.List
			data-slot="tabs-list"
			className={cn("flex flex-none gap-x-8 border-b border-border", className)}
			{...props}
		/>
	);
}

function TabsTrigger({ className, ...props }: TabsPrimitive.Tab.Props) {
	return (
		<TabsPrimitive.Tab
			data-slot="tabs-trigger"
			className={cn(
				"relative -mb-px inline-flex h-10 cursor-pointer items-center gap-2 px-3 text-body whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:text-disabled-fg disabled:hover:text-disabled-fg data-active:font-medium data-active:text-foreground",
				"after:pointer-events-none after:absolute after:inset-x-2 after:bottom-0 after:h-1 after:rounded-full data-active:after:bg-primary",
				className,
			)}
			{...props}
		/>
	);
}

function TabsContent({ className, ...props }: TabsPrimitive.Panel.Props) {
	return (
		<TabsPrimitive.Panel
			data-slot="tabs-content"
			className={cn("min-h-0 flex-1 text-body", className)}
			{...props}
		/>
	);
}

export { Tabs, TabsContent, TabsList, TabsTrigger };
