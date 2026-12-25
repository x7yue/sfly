import { Command as CommandPrimitive } from "cmdk";
import type * as React from "react";
import { useCallback, useRef } from "react";
import { KeyHint } from "#/components/page";
import { cn } from "#/lib/cn";
import { MORE_BELOW_FADE, trackMoreBelow } from "#/lib/scroll-more";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { SearchIcon } from "@/components/ui/icon";

/**
 * 命令面板（cmdk + Dialog，docs/DESIGN-SYSTEM.md §5、§3.4）：
 * 弹窗 640 × min(720, 100dvh − 96)（--command-w），r-2xl 24，p-0，实体浮层底 --popover；
 * 输入行 56（h-14）px-4；结果列表内边距 8（p-2）；组标 28 高；行高 36（h-9）px-3 r-md 8，选中 --selection 底 + 2px --primary 左条（rounded-full）；
 * 底栏 40 高，上分隔 --border。
 */
function Command({ className, ...props }: React.ComponentProps<typeof CommandPrimitive>) {
	return (
		<CommandPrimitive
			data-slot="command"
			className={cn(
				"flex size-full flex-col overflow-hidden bg-transparent text-foreground",
				className,
			)}
			{...props}
		/>
	);
}

function CommandDialog({
	title = "命令面板",
	description = "搜索页面、场景，或输入命令",
	children,
	className,
	showCloseButton = false,
	...props
}: Omit<React.ComponentProps<typeof Dialog>, "children"> & {
	title?: string;
	description?: string;
	className?: string;
	showCloseButton?: boolean;
	children: React.ReactNode;
}) {
	/** 打开面板前焦点所在的元素：Esc 关闭后回到这里。 */
	const opener = useRef<HTMLElement | null>(null);
	/** 已经处理过的弹窗（每次打开都是新的弹窗元素）。 */
	const seen = useRef(new WeakSet<Element>());
	/**
	 * 弹窗一挂载就把焦点交给搜索框（React 提交阶段同步执行）。弹窗自己的初始焦点要等下一帧
	 *（Base UI 的 FloatingFocusManager 用 requestAnimationFrame），按 Ctrl K 后紧接着输入的字
	 * 会落在背后的页面上丢掉，回车就执行了过滤前的第一条命令（#280，添加节点菜单的 #123 是同一个问题）。
	 * 这样一来 Base UI 记下的「打开前的焦点」成了搜索框本身，所以先在这里记下打开前的焦点，关闭时由 finalFocus 交还。
	 */
	const focusSearch = useCallback((popup: HTMLElement | null) => {
		if (!popup || seen.current.has(popup)) return;
		seen.current.add(popup);
		const active = document.activeElement;
		opener.current = active instanceof HTMLElement ? active : null;
		popup.querySelector<HTMLInputElement>("[cmdk-input]")?.focus({ preventScroll: true });
	}, []);

	return (
		<Dialog pointerDismiss="always" {...props}>
			<DialogContent
				className={cn(
					"h-[min(720px,calc(100dvh-96px))] w-(--command-w) max-w-[calc(100vw-64px)] gap-0 overflow-hidden rounded-2xl p-0",
					className,
				)}
				showCloseButton={showCloseButton}
				ref={focusSearch}
				// 打开前页面上没有焦点时按 Base UI 的默认行为处理。
				finalFocus={() => {
					const back = opener.current;
					return back?.isConnected && back !== document.body ? back : true;
				}}
			>
				{/* 标题只给读屏器（作为弹窗的名称），放在弹窗内部，关闭时不留在页面上。 */}
				<DialogHeader className="sr-only">
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>{description}</DialogDescription>
				</DialogHeader>
				{children}
			</DialogContent>
		</Dialog>
	);
}

function CommandInput({
	className,
	...props
}: React.ComponentProps<typeof CommandPrimitive.Input>) {
	return (
		<div
			data-slot="command-input-wrapper"
			className="flex h-14 flex-none items-center gap-3 border-b border-border px-4"
		>
			<SearchIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
			<CommandPrimitive.Input
				data-slot="command-input"
				className={cn(
					"h-full w-full bg-transparent text-lead text-foreground outline-none placeholder:text-muted-foreground focus:outline-hidden disabled:cursor-not-allowed disabled:text-disabled-fg",
					className,
				)}
				{...props}
			/>
			<span className="ml-auto flex-none">
				<KeyHint keys="Esc" />
			</span>
		</div>
	);
}

function CommandList({
	className,
	label = "结果",
	...props
}: React.ComponentProps<typeof CommandPrimitive.List>) {
	return (
		<CommandPrimitive.List
			data-slot="command-list"
			ref={trackMoreBelow}
			label={label}
			className={cn(
				// 下面还有内容时（trackMoreBelow 加 data-more-below）底边渐隐，切在行中间的那一行不再像被盖住；
				// 用方向键选中的项滚到渐隐区上面（scroll-pb-9 比渐隐区高 4px）。
				"max-h-[620px] flex-1 scroll-pt-2 scroll-pb-10 overflow-x-hidden overflow-y-auto p-2 outline-none",
				MORE_BELOW_FADE,
				className,
			)}
			{...props}
		/>
	);
}

function CommandEmpty({
	className,
	...props
}: React.ComponentProps<typeof CommandPrimitive.Empty>) {
	return (
		<CommandPrimitive.Empty
			data-slot="command-empty"
			className={cn("py-8 text-center text-body text-ink-subtle", className)}
			{...props}
		/>
	);
}

function CommandGroup({
	className,
	...props
}: React.ComponentProps<typeof CommandPrimitive.Group>) {
	return (
		<CommandPrimitive.Group
			data-slot="command-group"
			className={cn(
				"overflow-hidden text-foreground **:[[cmdk-group-heading]]:flex **:[[cmdk-group-heading]]:h-7 **:[[cmdk-group-heading]]:items-center **:[[cmdk-group-heading]]:px-3 **:[[cmdk-group-heading]]:text-caption **:[[cmdk-group-heading]]:text-muted-foreground",
				className,
			)}
			{...props}
		/>
	);
}

function CommandSeparator({
	className,
	...props
}: React.ComponentProps<typeof CommandPrimitive.Separator>) {
	return (
		<CommandPrimitive.Separator
			data-slot="command-separator"
			className={cn("-mx-2 my-1 h-px bg-border", className)}
			{...props}
		/>
	);
}

function CommandItem({
	className,
	children,
	...props
}: React.ComponentProps<typeof CommandPrimitive.Item>) {
	return (
		<CommandPrimitive.Item
			data-slot="command-item"
			className={cn(
				"group/command-item relative flex h-9 cursor-pointer items-center gap-2 rounded-md px-3 text-body outline-hidden select-none before:pointer-events-none before:absolute before:inset-y-1 before:left-0 before:w-1 before:rounded-full data-[disabled=true]:pointer-events-none data-[disabled=true]:bg-disabled-bg data-[disabled=true]:text-disabled-fg data-selected:bg-selection data-selected:text-foreground data-selected:before:bg-primary [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg]:text-muted-foreground [&_svg:not([class*='size-'])]:size-4",
				className,
			)}
			{...props}
		>
			{children}
		</CommandPrimitive.Item>
	);
}

function CommandShortcut({ className, ...props }: React.ComponentProps<"span">) {
	return (
		<span
			data-slot="command-shortcut"
			className={cn(
				"ml-auto flex flex-none items-center gap-1 font-mono text-mono-sm text-muted-foreground",
				className,
			)}
			{...props}
		/>
	);
}

export {
	Command,
	CommandDialog,
	CommandInput,
	CommandList,
	CommandEmpty,
	CommandGroup,
	CommandItem,
	CommandShortcut,
	CommandSeparator,
};
