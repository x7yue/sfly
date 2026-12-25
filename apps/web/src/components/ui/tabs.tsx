import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import { cn } from "#/lib/cn";

/**
 * 页签（SPEC 5.4）：高 42；激活 14/22 500 fg-1 + 2px accent 下划线（r-pill 端点，比文字宽出左右各 2）；
 * 未激活 400 fg-3；底部分隔线 border；相邻 tab 间距 26。禁用只退文字色到 disabled-fg，不降整块不透明度。
 * 下划线画在每个 tab 自己的 ::after 上：宽度 = 内容的左右内边距（px-2.5 = 10）让出 8，再左右各伸 4。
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
			className={cn("flex flex-none gap-x-6.5 border-b border-border", className)}
			{...props}
		/>
	);
}

function TabsTrigger({ className, ...props }: TabsPrimitive.Tab.Props) {
	return (
		<TabsPrimitive.Tab
			data-slot="tabs-trigger"
			className={cn(
				"relative -mb-px inline-flex h-10.5 cursor-pointer items-center gap-1.5 px-2.5 text-body whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:text-disabled-fg disabled:hover:text-disabled-fg data-active:font-medium data-active:text-foreground",
				"after:pointer-events-none after:absolute after:inset-x-1.5 after:bottom-0 after:h-0.5 after:rounded-full data-active:after:bg-primary",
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
