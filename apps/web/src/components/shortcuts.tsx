import { Fragment, useEffect, useRef, useSyncExternalStore } from "react";
import { cn } from "#/lib/cn";
import { dialogOpen, inCanvasArea, isEditable } from "#/lib/focus";
import { MORE_BELOW_FADE, trackMoreBelow } from "#/lib/scroll-more";
import {
	type PaletteShortcut,
	SHORTCUTS,
	type ShortcutGroup,
	type ShortcutId,
	ShortcutMatcher,
	shortcutRows,
} from "#/lib/shortcuts";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Keys } from "./page";

/**
 * 快捷键绑定（注册表见 #/lib/shortcuts）：
 *
 *   useShortcut("go-agents", () => navigate({ to: "/p/$project/agents", params: { project } }));
 *
 * 同一个快捷键被多处绑定时，最后挂载的生效（例如全屏页覆盖全局行为），卸载后恢复上一个。
 * `enabled` 为 false（或 id 传 null）时不绑定：键不被拦截，登记了 `palette` 的快捷键也不出现在命令面板里。
 * 全局只有一个 keydown 监听（ShortcutListener，挂在根路由），只匹配当前绑定了处理函数的快捷键。
 */

type Handler = () => void;
const handlers = new Map<ShortcutId, Handler[]>();

const isBound = (id: ShortcutId) => (handlers.get(id)?.length ?? 0) > 0;

const bindingListeners = new Set<() => void>();
let paletteCommands: readonly PaletteShortcut[] = [];

function bindingsChanged() {
	paletteCommands = SHORTCUTS.filter((s): s is PaletteShortcut => "palette" in s && isBound(s.id));
	for (const listener of bindingListeners) listener();
}

export function useShortcut(id: ShortcutId | null, handler: Handler, enabled = true) {
	const ref = useRef(handler);
	ref.current = handler;
	useEffect(() => {
		if (id === null || !enabled) return;
		const entry: Handler = () => ref.current();
		handlers.set(id, [...(handlers.get(id) ?? []), entry]);
		bindingsChanged();
		return () => {
			handlers.set(
				id,
				(handlers.get(id) ?? []).filter((h) => h !== entry),
			);
			bindingsChanged();
		};
	}, [id, enabled]);
}

/** 当前页面绑定了处理函数、并且登记了 `palette` 的快捷键（注册表顺序）：命令面板的「当前页面」分组。 */
export function usePaletteCommands(): readonly PaletteShortcut[] {
	return useSyncExternalStore(
		(listener) => {
			bindingListeners.add(listener);
			return () => bindingListeners.delete(listener);
		},
		() => paletteCommands,
		() => paletteCommands,
	);
}

/** 执行快捷键的处理函数（命令面板的命令）：与按键分发同一个规则，最后挂载的生效；没有绑定时什么也不做。 */
export function runShortcut(id: ShortcutId) {
	handlers.get(id)?.at(-1)?.();
}

/** 全局快捷键监听；挂在根路由一次。 */
export function ShortcutListener() {
	useEffect(() => {
		const matcher = new ShortcutMatcher(SHORTCUTS);
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.repeat || event.isComposing) return;
			const id = matcher.handle(
				{
					key: event.key,
					ctrlKey: event.ctrlKey,
					metaKey: event.metaKey,
					altKey: event.altKey,
					shiftKey: event.shiftKey,
					editable: isEditable(event.target),
					inDialog: dialogOpen(),
					offCanvas: !inCanvasArea(event.target),
				},
				performance.now(),
				isBound,
			);
			if (!id) return;
			event.preventDefault();
			runShortcut(id);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);
	return null;
}

const GROUPS: ShortcutGroup[] = ["全局", "编排画布", "运行监控", "列表页"];

/** 快捷键面板（?）：内容全部来自注册表。 */
export function ShortcutsDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			{/* 宽度跟着内容走（至少 740px）：名称不折行，最宽的一行（名称加按键）放得下。窗口宽到放得下四列（1100px 起）时
			    排四列，放得下五列（1300px 起）时排五列：1440×900 里五列整个面板放得下、不用滚；放不下的窗口（1280×800 等）
			    面板自己滚，下面还有内容时底边渐隐。 */}
			<DialogContent className="w-fit min-w-[740px]">
				<DialogHeader>
					<DialogTitle>快捷键</DialogTitle>
				</DialogHeader>
				<div ref={trackMoreBelow} className={cn("overflow-y-auto", MORE_BELOW_FADE)}>
					{GROUPS.map((group) => {
						const rows = shortcutRows(group);
						if (rows.length === 0) return null;
						return (
							<section key={group} aria-label={group}>
								<h4 className="mt-1 mb-1 text-caption font-medium text-muted-foreground">
									{group}
								</h4>
								<dl className="m-0 grid grid-flow-dense grid-cols-[repeat(3,minmax(max-content,1fr))] gap-x-6 min-[1100px]:grid-cols-[repeat(4,minmax(max-content,1fr))] min-[1300px]:grid-cols-[repeat(5,minmax(max-content,1fr))]">
									{rows.map((row) => (
										<div
											key={row.ids[0]}
											className={cn(
												"flex items-center gap-3 border-b border-border py-0.75 text-meta",
												// 合成的行（名称加两个键）比别的行宽出一截：占一列的话五列都要跟着加宽，面板撑到铺满窗口；占两列，
												// 别的行的宽度不变。dense：一行放不下两列时让后面的行补上空位。占两列的行里按键紧跟在名称后面
												// （别的行名称在左、按键顶到右端；这一行宽出一倍，顶到右端会在中间空出一大截）。
												row.ids.length > 1 ? "col-span-2" : "justify-between",
											)}
										>
											<dt className="whitespace-nowrap">{row.label}</dt>
											<dd className="m-0 flex flex-none items-center gap-1.5">
												{row.ids.map((id, i) => (
													<Fragment key={id}>
														{i > 0 && (
															<span className="text-caption text-muted-foreground">或</span>
														)}
														<Keys shortcut={id} />
													</Fragment>
												))}
											</dd>
										</div>
									))}
								</dl>
							</section>
						);
					})}
				</div>
			</DialogContent>
		</Dialog>
	);
}
