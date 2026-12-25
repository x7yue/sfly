import type * as React from "react";
import { useEffect } from "react";
import { Toaster as Sonner, type ToasterProps } from "sonner";
import { TOAST_HOLD_MS } from "#/components/feedback/toast-timing";
import {
	CircleCheckIcon,
	InfoIcon,
	LoaderCircleIcon,
	OctagonXIcon,
	TriangleAlertIcon,
} from "@/components/ui/icon";

/** sonner 的通知列表（`<ol>`），Alt+T 把焦点移到它上面。 */
const TOASTER = "[data-sonner-toaster]";

/**
 * sonner 在 Alt+T 把焦点移进通知区域时记下原来的元素，焦点离开通知区域（blur）时还回去，通知区域卸载时也还一次。
 * 问题出在焦点所在的通知被移走的时候（点了「撤销」、通知消失）：sonner 收不到这次失焦（浏览器补发的 focusout 在节点被移走的过程中，到不了它的 onBlur），一直以为焦点还在里面，
 * 几秒后最后一条通知消失、通知区域卸载，它才把焦点抢回记下的元素——这时用户可能已经在弹窗或别的输入里，
 * 紧跟着的 Enter 就落在被抢到焦点的链接上。这里在焦点随通知消失的那一刻就让 sonner 收到一次 blur：焦点当场还回去，记录也清掉。
 *
 * 记的是「最后拿到焦点的元素」而不是「焦点在不在通知区域里」：点页面空白离开通知区域时焦点回到 body，
 * 没有任何 focusin 能把这个布尔量改回去，之后的任意一次渲染都会被误当成「元素被移走」，在通知列表上闪一下焦点。
 * 元素是否被移走要看 focusout 的下一个微任务：派发那一刻它还在文档里，之后才真的移走。
 */
function useReleaseFocusWithToast() {
	useEffect(() => {
		/** 焦点在通知区域里时最后拿到焦点的元素；焦点正常离开通知区域时清掉。 */
		let last: Element | null = null;
		const within = (element: Element | null) => element?.closest(TOASTER) != null;
		const release = () => {
			const list = document.querySelector<HTMLElement>(TOASTER);
			list?.focus({ preventScroll: true });
			list?.blur();
		};
		const onFocusIn = (event: FocusEvent) => {
			const target = event.target as Element | null;
			last = within(target) ? target : null;
		};
		// 正常离开（Tab 出去、点了页面空白）时目标还在文档里，记录清掉就完了。
		const onFocusOut = (event: FocusEvent) => {
			const target = event.target as Element | null;
			if (!within(target)) return;
			queueMicrotask(() => {
				if (last === target && target?.isConnected) last = null;
			});
		};
		const observer = new MutationObserver(() => {
			if (!last || last.isConnected || document.activeElement !== document.body) return;
			// 元素被随通知一起移走，浏览器把焦点收回 body；sonner 收不到这次失焦，补一次聚焦再失焦让它当场还回去、记录清掉。
			last = null;
			release();
		});
		document.addEventListener("focusin", onFocusIn);
		document.addEventListener("focusout", onFocusOut);
		observer.observe(document.body, { childList: true, subtree: true });
		return () => {
			document.removeEventListener("focusin", onFocusIn);
			document.removeEventListener("focusout", onFocusOut);
			observer.disconnect();
		};
	}, []);
}

/**
 * 通知容器（sonner）。只做深色主题，挂在应用根部一次（GlobalOverlays）；
 * 发通知用 `#/components/feedback/notify`，不直接调用 sonner。
 *
 * 位置在底部居中（离底 28，SPEC 5.7）：全屏页（画布、运行监控）的顶栏中间放的是运行状态与失败摘要，通知不压在上面；
 * 画布页抬到工具条上面，右侧抽屉打开时在左下角。
 * Alt+T 把焦点移到通知区域（sonner 自带），带「撤销」的通知用键盘也点得到。
 */
const Toaster = ({ ...props }: ToasterProps) => {
	useReleaseFocusWithToast();
	return (
		<Sonner
			theme="dark"
			position="bottom-center"
			visibleToasts={1}
			customAriaLabel="通知（Alt+T 跳到这里）"
			// SPEC 5.7：底部居中，离底 28。
			offset={{ bottom: 28 }}
			mobileOffset={{ bottom: 28 }}
			// 右侧抽屉（运行抽屉）打开时通知挪到左下角，不盖住抽屉底部的按钮：bottom-center 靠 left:50% + translateX(-50%) 居中，改成靠左就要清掉位移。
			// 画布里底部中间是画布工具条（高 42、离底 14，顶在 56）：通知抬到它上面，留 8 的缝（56 + 8 = 64），否则压住「撤销」等按钮。
			className="toaster group [body:has([data-slot=sheet-content][data-side=right])_&]:left-6! [body:has([data-slot=sheet-content][data-side=right])_&]:translate-x-0! [body:has([aria-label='画布工具'])_&]:bottom-[64px]!"
			icons={{
				success: <CircleCheckIcon className="size-4 text-ok" />,
				info: <InfoIcon className="size-4 text-ink-subtle" />,
				warning: <TriangleAlertIcon className="size-4 text-warn" />,
				error: <OctagonXIcon className="size-4 text-danger" />,
				loading: <LoaderCircleIcon className="size-4 animate-spin text-ink-subtle" />,
			}}
			style={
				{
					"--normal-bg": "var(--muted)",
					"--normal-text": "var(--foreground)",
					"--normal-border": "var(--border-strong)",
					"--border-radius": "var(--radius-md)",
				} as React.CSSProperties
			}
			toastOptions={{
				closeButtonAriaLabel: "关闭通知",
				// SPEC 5.7：停留 2200ms，hover 暂停计时（sonner 自带）；同屏 1 条（visibleToasts=1）。
				duration: TOAST_HOLD_MS,
				classNames: {
					// 进出场与其他浮层同一档节奏（sonner 默认 400ms 还过渡高度，堆叠变化时逐帧重排）；高度变化瞬时完成。
					toast:
						"font-sans! text-meta! shadow-menu! transition-[transform,opacity,box-shadow]! duration-(--dur-3)! ease-out!",
					description: "text-caption! text-ink-subtle!",
					// 透明底加描边：raised 底的按钮比 raised-2 的通知还暗，看起来像凹进去的。
					actionButton:
						"bg-transparent! text-foreground! border! border-border-strong! hover:bg-foreground/8!",
					// 第二个按钮（「保留」这类不改东西的选择）：不描边，退后一档。
					cancelButton:
						"bg-transparent! text-ink-subtle! hover:text-foreground! hover:bg-foreground/8!",
					closeButton: "bg-muted! border-border-strong! text-ink-subtle! hover:text-foreground!",
				},
			}}
			{...props}
		/>
	);
};

export { Toaster };
