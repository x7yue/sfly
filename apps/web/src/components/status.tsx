import type { RunNotificationState, RunStatus } from "@sfly/schema";
import { BanIcon, CheckIcon, ClockIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { cn } from "#/lib/cn";
import {
	CANCELLING_LABEL,
	FORCE_CANCELLING_LABEL,
	RUN_NOTIFICATION_STATUS_LABEL,
	RUN_STATUS_LABEL,
} from "#/lib/copy";
import { nodeStatusDisplay } from "#/lib/node-status";

/**
 * 状态语法见 docs/design/iris/M4-spec/SPEC.md 的 4.5 / 5.5。状态一律用这些组件表达，不要自己拼颜色。
 *
 * 六个状态 token（M-03）：ok / warn / danger / running / queued / skipped。
 * 七个标签词表映射到六个 token：成功→ok；失败→danger；运行中→running；排队中→queued；已跳过→skipped；
 * 已取消→skipped；重试→warn。`accent` 不是状态色。
 */
export type StatusKind = "ok" | "warn" | "danger" | "running" | "queued" | "skipped";

/** 六个状态 token 的固定顺序（图例、对照表共用）。 */
export const STATUS_KINDS: readonly StatusKind[] = [
	"ok",
	"warn",
	"danger",
	"running",
	"queued",
	"skipped",
];

/** 七个状态标签（SPEC 4.5 词表）。 */
export type StatusLabel = "成功" | "失败" | "运行中" | "排队中" | "已跳过" | "已取消" | "重试";

/** 七标签 → 六 token。「已取消」归 skipped（斜杠环），「重试」归 warn。 */
export const STATUS_LABEL_KIND: Record<StatusLabel, StatusKind> = {
	成功: "ok",
	失败: "danger",
	运行中: "running",
	排队中: "queued",
	已跳过: "skipped",
	已取消: "skipped",
	重试: "warn",
};

/** 按标签词表查它显示成哪个状态 token；不在七标签里的返回 undefined。 */
export const statusKindOf = (label: string): StatusKind | undefined =>
	Object.hasOwn(STATUS_LABEL_KIND, label) ? STATUS_LABEL_KIND[label as StatusLabel] : undefined;

/** 每种状态 token 的规范标签（胶囊底、文字色、前导形状见 STATUS 与 StatusCapsule）。 */
export const STATUS_LABEL: Record<StatusKind, StatusLabel> = {
	ok: "成功",
	warn: "重试",
	danger: "失败",
	running: "运行中",
	queued: "排队中",
	skipped: "已跳过",
};

/** 7–8px 的状态形状：每种状态一个，不看颜色（色觉缺陷、强制颜色模式）、不看动画（减少动效）也能分辨。 */
type StatusMark = "disc" | "triangle" | "diamond" | "ring-dot" | "ring" | "slashed";

export interface StatusLook {
	tone: string;
	/** 状态文字的颜色：彩色状态用状态色，中性（已跳过）用辅助文字色，在所有表面上 ≥ 4.5:1。 */
	text: string;
	mark: StatusMark;
	area: {
		/**
		 * 需要处理或正在发生的状态（执行中、失败、等待）满高，其余矮一档：
		 * 红色盲看来失败的红和成功的绿几乎同色，靠高度分开。
		 */
		tall: boolean;
		box: string;
		svg: string;
	};
	pulse: boolean;
	/**
	 * 画布上的样子（节点卡片与连线，docs/DESIGN-SYSTEM.md §2.3「站点胶囊」）。
	 * - `lamp`：站点灯的三种样子，要盯的（`watch`，和满高的面积色块是同一组）是状态色淡底加描边，看全图时放大；
	 *   走完了的（`passed`）贴着所在底色，看全图时缩成小点；还没轮到的（`ahead`）只有一圈描边。
	 * - `line`：要盯的状态的细线，站点灯的灯圈和卡片底边的进度线用它（执行中是 `running`，不是实心色块）。
	 * - `stroke`：要盯的状态画在卡片描边、站外一行和进入它的连线上的颜色。
	 */
	canvas:
		| { lamp: "watch"; line: string; stroke: string }
		| { lamp: "passed" | "ahead"; line?: undefined; stroke?: undefined };
}

export const STATUS: Record<StatusKind, StatusLook> = {
	ok: {
		tone: "text-ok",
		text: "text-ok",
		mark: "disc",
		area: { tall: false, box: "bg-ok-bg", svg: "fill-ok-bg" },
		pulse: false,
		canvas: { lamp: "passed" },
	},
	warn: {
		tone: "text-warn",
		text: "text-warn",
		mark: "triangle",
		area: {
			tall: true,
			box: "border border-warn bg-warn-bg",
			svg: "fill-warn-bg stroke-warn",
		},
		pulse: false,
		canvas: { lamp: "watch", line: "var(--warn)", stroke: "var(--warn)" },
	},
	danger: {
		tone: "text-danger",
		text: "text-danger",
		mark: "diamond",
		area: { tall: true, box: "bg-danger-bg", svg: "fill-danger-bg" },
		pulse: false,
		canvas: { lamp: "watch", line: "var(--danger)", stroke: "var(--danger)" },
	},
	running: {
		tone: "text-running",
		text: "text-running",
		mark: "ring-dot",
		area: {
			tall: true,
			box: "border border-running bg-running-bg",
			svg: "fill-running-bg stroke-running",
		},
		pulse: true,
		canvas: { lamp: "watch", line: "var(--running)", stroke: "var(--running)" },
	},
	// 排队是「轮到了，在等 Agent 的槽位」，不是要人处理的等待，所以是中性灰；静止时钟环（缩略图里是描边）与待执行的空槽区分。
	queued: {
		tone: "text-queued",
		text: "text-muted-foreground",
		mark: "ring",
		area: {
			tall: false,
			box: "bg-queued-bg bg-[repeating-linear-gradient(135deg,var(--queued)_0_1.5px,transparent_1.5px_4px)]",
			svg: "fill-queued-bg stroke-queued",
		},
		pulse: false,
		canvas: { lamp: "ahead" },
	},
	// 已跳过 / 已取消 / 已停止：斜杠环，多边形一律静止。
	skipped: {
		tone: "text-skipped",
		text: "text-muted-foreground",
		mark: "slashed",
		area: {
			tall: false,
			box: "border border-border-strong",
			svg: "fill-none stroke-border-strong",
		},
		pulse: false,
		canvas: { lamp: "passed" },
	},
};

/** 运行状态与链实例状态的显示（各页面共用这一张表）。 */
const RUN_STATUS_KIND: Record<RunStatus, StatusKind> = {
	running: "running",
	success: "ok",
	failed: "danger",
	cancelled: "skipped",
};

export interface StatusView {
	kind: StatusKind;
	label: string;
}

/**
 * 运行（或链实例）的状态：已请求取消、还没结束的显示为「取消中」（强制终止后「强制终止中」），
 * 不显示成「运行中」（故事 70）。
 */
export function runStatusView(
	status: string,
	cancel?: { cancelling: boolean; forced?: boolean },
): StatusView {
	if (status === "running" && cancel?.cancelling) {
		return {
			kind: "skipped",
			label: cancel.forced ? FORCE_CANCELLING_LABEL : CANCELLING_LABEL,
		};
	}
	const known = status in RUN_STATUS_KIND;
	return known
		? { kind: RUN_STATUS_KIND[status as RunStatus], label: RUN_STATUS_LABEL[status as RunStatus] }
		: { kind: "queued", label: status };
}

/** 节点（最后一次尝试）的状态；显示规则见 lib/node-status。 */
export function nodeStatusView(status: string): StatusView {
	const display = nodeStatusDisplay(status);
	return display ? { kind: display.kind, label: display.label } : { kind: "queued", label: status };
}

/** 运行通知的状态（运行抽屉里的一行）：排队中、已送达、投递失败、已丢弃（机器人被删除）、未发送（没进队列）。 */
const RUN_NOTIFICATION_KIND: Record<RunNotificationState["status"], StatusKind> = {
	queued: "queued",
	delivered: "ok",
	failed: "danger",
	discarded: "warn",
	not_sent: "warn",
};

export const runNotificationView = (status: RunNotificationState["status"]): StatusView => ({
	kind: RUN_NOTIFICATION_KIND[status],
	label: RUN_NOTIFICATION_STATUS_LABEL[status],
});

const RING = <circle cx={4} cy={4} r={3.25} fill="none" strokeWidth={1.5} />;
const MARK: Record<StatusMark, React.ReactNode> = {
	disc: <circle cx={4} cy={4} r={3.5} />,
	"ring-dot": (
		<>
			<circle cx={4} cy={4} r={3.5} fill="none" strokeWidth={1} />
			<circle cx={4} cy={4} r={2} />
		</>
	),
	diamond: <path d="M4 .25 7.75 4 4 7.75 .25 4Z" />,
	triangle: <path d="M4 .5 7.9 7.5H.1Z" />,
	ring: RING,
	slashed: (
		<>
			{RING}
			<path d="M1.7 6.3 6.3 1.7" fill="none" strokeWidth={1.5} />
			<path d="M1.6 4h4.8" fill="none" strokeWidth={1.5} />
		</>
	),
};

/**
 * 状态点：8px（节点卡 / 表格行），6px（胶囊 / 侧栏 / 保存态）传 `size="sm"`。
 * 单独使用时自带状态色（例如时间线的行标签）；需要文字时用 StatusPill / StatusCapsule。
 * 默认静止；`pulse` 只对执行中生效，一屏里每个执行中的对象只在它的前沿打开一处。
 * `label` 给出可访问名称（`role="img" aria-label`）；不给时是装饰性的，读屏跳过。
 */
export function StatusDot({
	kind,
	pulse = false,
	size = "md",
	label,
	className,
}: {
	kind: StatusKind;
	pulse?: boolean;
	size?: "md" | "sm";
	label?: string;
	className?: string;
}) {
	const look = STATUS[kind];
	return (
		<i
			{...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
			data-status-dot={kind}
			className={cn(
				"relative inline-grid flex-none place-items-center rounded-full",
				size === "sm" ? "size-1.5" : "size-2",
				look.tone,
				pulse && look.pulse && "pulse-ring",
				className,
			)}
		>
			<svg
				aria-hidden="true"
				viewBox="0 0 8 8"
				fill="currentColor"
				stroke="currentColor"
				strokeWidth={0}
				className="size-full overflow-visible"
			>
				{MARK[look.mark]}
			</svg>
		</i>
	);
}

/** 状态文字行：状态点 + 文字（原有各页面的行内状态写法）。新的状态胶囊见 StatusCapsule。 */
export function StatusPill({
	kind,
	pulse = false,
	children,
	className,
}: {
	kind: StatusKind;
	pulse?: boolean;
	children: React.ReactNode;
	className?: string;
}) {
	return (
		<span
			data-status={kind}
			className={cn(
				"inline-flex items-center gap-1.5 text-caption font-medium whitespace-nowrap",
				STATUS[kind].text,
				className,
			)}
		>
			<StatusDot kind={kind} pulse={pulse} />
			{children}
		</span>
	);
}

/** 胶囊的前导形状（SPEC 5.5）：✓ / ⚠ / ✕ / 6px 圆点带光晕 / 时钟 / 斜杠环，都是 11px。 */
const CAPSULE_LEAD: Record<StatusKind, { surface: string; text: string; icon: React.ReactNode }> = {
	ok: { surface: "bg-ok-bg", text: "text-ok", icon: <CheckIcon className="size-2.75" /> },
	warn: {
		surface: "bg-warn-bg",
		text: "text-warn",
		icon: <TriangleAlertIcon className="size-2.75" />,
	},
	danger: { surface: "bg-danger-bg", text: "text-danger", icon: <XIcon className="size-2.75" /> },
	running: { surface: "bg-running-bg", text: "text-running", icon: null },
	queued: {
		surface: "bg-queued-bg",
		text: "text-queued",
		icon: <ClockIcon className="size-2.75" />,
	},
	skipped: {
		surface: "bg-skipped-bg",
		text: "text-skipped",
		icon: <BanIcon className="size-2.75" />,
	},
};

/**
 * 状态胶囊（SPEC 5.5）：高 24 · r-pill · 12/16 500 · `-bg` 底 + 主色文字 + 11px 前导图标 · 左 8 右 10。
 * 只给 `label` 时按七标签词表找 token（「已取消」→ skipped、「重试」→ warn）；也可以直接给 `kind`。
 */
export function StatusCapsule({
	kind,
	label,
	className,
}: {
	kind?: StatusKind;
	label?: string;
	className?: string;
}) {
	const text = label ?? (kind ? STATUS_LABEL[kind] : "");
	const resolved: StatusKind = kind ?? statusKindOf(text) ?? "queued";
	const look = CAPSULE_LEAD[resolved];
	return (
		<span
			role="img"
			aria-label={text}
			data-status={resolved}
			data-slot="status-capsule"
			className={cn(
				"inline-flex h-6 flex-none items-center gap-1.5 rounded-full pr-2.5 pl-2 text-caption font-medium whitespace-nowrap",
				look.surface,
				look.text,
				className,
			)}
		>
			<span aria-hidden="true" className="inline-grid size-2.75 flex-none place-items-center">
				{resolved === "running" ? (
					<StatusDot kind="running" size="sm" pulse className="shadow-run" />
				) : (
					look.icon
				)}
			</span>
			{text}
		</span>
	);
}

/**
 * 页面上所有执行中的脉冲同一相位：新挂载的脉冲（新链路、重试）对齐到文档时间线的同一节拍，不会此起彼伏。
 * 在应用入口调用一次。
 */
export function alignPulses(root: Document) {
	root.addEventListener("animationstart", (event) => {
		if (event.animationName !== "status-pulse" || !(event.target instanceof Element)) return;
		for (const animation of event.target.getAnimations({ subtree: true })) {
			if (animation instanceof CSSAnimation && animation.animationName === "status-pulse") {
				animation.startTime = 0;
			}
		}
	});
}
