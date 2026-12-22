import { createElement, type ReactNode } from "react";
import { type ExternalToast, toast } from "sonner";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import type { TextPart } from "#/lib/untrusted-text";

/**
 * 操作结果通知：成功、警告、失败三种，另有中性的 info。
 * 页面里一律用它，不直接调用 sonner，保证文案与时长一致；通知容器由根路由挂载一次。
 *
 *   notify.success("已保存第 3 版");
 *   notify.error("保存失败", { description: error.message });
 *   notify.success([fixed`已归档「`, member("scenario.name", name), fixed`」`], { action: … });
 *
 * 通知只回执刚做完的操作，信息在别处也看得到（docs/DESIGN-SYSTEM.md §6.3「通知与横幅」）：
 * 页面状态里需要立刻注意的（运行失败、连接断开）用 `Banner`；弹窗里的错误写在弹窗里，不发通知。
 *
 * 带操作（「撤销」）的通知和失败的通知不自动消失，有关闭按钮：键盘用户用 Alt+T 跳过去也来得及。
 */
/** 停留 2200ms（SPEC 5.7 / 6.2）；警告读一倍，留 4400ms。 */
const DURATION = 2200;

const persistent = { duration: Number.POSITIVE_INFINITY, closeButton: true } as const;

/** 对外的选项不含 `duration`：时长由通知的种类决定，带操作的通知一律等用户关闭。说明也可以是各段。 */
export type NotifyOptions = Omit<ExternalToast, "duration" | "description"> & {
	description?: ExternalToast["description"] | readonly TextPart[];
};

/**
 * 通知里的文字（标题、说明）一律经 `UntrustedText`（#699）：说明常是 `error.message`，里面可能有 Agent 报的原文（名称、原因），
 * 控制字符不能在读屏立刻读出来的通知里生效。拼着成员写的名字的一句话（回执：「已删除密钥「…」」）传各段（`TextPart[]`，#714）：
 * 名字在自己的边界上按字段表处理，不先拼成一整串。
 */
export type NotifyText = string | readonly TextPart[];

const shown = (text: ReactNode | readonly TextPart[]): ReactNode =>
	typeof text === "string"
		? createElement(UntrustedText, { text, mode: "text" })
		: Array.isArray(text)
			? createElement(UntrustedParts, { parts: text as readonly TextPart[] })
			: (text as ReactNode);

const prepare = (options?: NotifyOptions): ExternalToast | undefined =>
	options?.description === undefined
		? (options as ExternalToast | undefined)
		: { ...options, description: shown(options.description as ReactNode | readonly TextPart[]) };

const withDefaults = (duration: number, options?: NotifyOptions): ExternalToast => ({
	...prepare(options),
	duration,
	...(options?.action ? persistent : {}),
});

export const notify = {
	success: (message: NotifyText, options?: NotifyOptions) =>
		toast.success(shown(message), withDefaults(DURATION, options)),
	info: (message: NotifyText, options?: NotifyOptions) =>
		toast.info(shown(message), withDefaults(DURATION, options)),
	warning: (message: NotifyText, options?: NotifyOptions) =>
		toast.warning(shown(message), withDefaults(DURATION * 2, options)),
	error: (message: NotifyText, options?: NotifyOptions) =>
		toast.error(shown(message), { ...prepare(options), ...persistent }),
	/** 收起一条通知（它说的操作已经过时，例如「还原」之后又做了别的修改）。 */
	dismiss: (id: string | number) => toast.dismiss(id),
};
