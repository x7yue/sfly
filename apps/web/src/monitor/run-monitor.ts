import type { NodeRunState } from "#/components/canvas/context";
import type { StatusKind } from "#/components/status";

/**
 * 运行监控页（#1403）的纯逻辑：三态（02-A 运行中 / 02-B 失败 / 02-C 等待 Agent 槽位）的顶栏文案与按钮、
 * 运行耗时 / 排队等待的写法、节点状态到视觉的映射。页面与单测都从这里读，不在组件里散着判断。
 */

export type RunMonitorPhase = "running" | "failed" | "queued" | "success" | "cancelled";

/** 判断三态需要的最小运行视图：状态与各链节点的状态。 */
export interface RunPhaseInput {
	readonly status: string;
	readonly chains: readonly { readonly nodes: readonly { readonly status: string }[] }[];
}

/**
 * 02-B 失败：运行已经失败。
 * 02-C 等待 Agent 槽位：运行还在进行，没有节点在执行，还有节点在排队。
 * 已结束的运行按结果给胶囊（成功 / 已取消），按钮与 02-A 相同（复制运行号 + 打开场景）。
 */
export function runMonitorPhase(run: RunPhaseInput): RunMonitorPhase {
	if (run.status === "failed") return "failed";
	if (run.status === "success") return "success";
	if (run.status === "cancelled") return "cancelled";
	if (run.status === "running") {
		const nodes = run.chains.flatMap((c) => c.nodes);
		// 有节点正在执行（或准备中、等待中）就不是排队；入口节点做完、其余节点都还在排队也算 02-C。
		if (
			nodes.some(
				(n) => n.status === "running" || n.status === "dispatched" || n.status === "waiting",
			)
		)
			return "running";
		return nodes.some((n) => n.status === "queued") ? "queued" : "running";
	}
	return "running";
}

interface TopbarButton {
	id: "copy" | "open-scene" | "rerun" | "cancel-queue";
	label: string;
	/** 主按钮（accent 实心）。02-B 失败时没有主按钮。 */
	primary: boolean;
	tone?: "danger";
}

export interface RunMonitorTopbarModel {
	capsule: { label: string; kind: StatusKind };
	buttons: TopbarButton[];
}

const COPY: TopbarButton = { id: "copy", label: "复制运行号", primary: false };
const OPEN_SCENE: TopbarButton = { id: "open-scene", label: "打开场景", primary: true };

/** 顶栏三态：胶囊文案与右侧按钮。 */
export function runMonitorTopbar(phase: RunMonitorPhase): RunMonitorTopbarModel {
	if (phase === "failed")
		return {
			capsule: { label: "失败", kind: "danger" },
			buttons: [COPY, { id: "rerun", label: "重新运行", primary: false }],
		};
	if (phase === "queued")
		return {
			capsule: { label: "排队中", kind: "queued" },
			buttons: [
				{ id: "cancel-queue", label: "取消排队", primary: false, tone: "danger" },
				OPEN_SCENE,
			],
		};
	if (phase === "success")
		return { capsule: { label: "成功", kind: "ok" }, buttons: [COPY, OPEN_SCENE] };
	if (phase === "cancelled")
		return { capsule: { label: "已取消", kind: "skipped" }, buttons: [COPY, OPEN_SCENE] };
	return { capsule: { label: "运行中", kind: "running" }, buttons: [COPY, OPEN_SCENE] };
}

/** 运行耗时：「12 秒」「2 分 14 秒」「1 小时 2 分 3 秒」。负数按 0。 */
export function formatRunElapsed(ms: number): string {
	const sec = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(sec / 3600);
	const m = Math.floor((sec % 3600) / 60);
	const s = sec % 60;
	if (h > 0) return `${h} 小时 ${m} 分 ${s} 秒`;
	if (m > 0) return `${m} 分 ${s} 秒`;
	return `${s} 秒`;
}

/** 02-C 的等待时长：「已等待 12 秒」。 */
export function formatQueueWait(ms: number): string {
	return `已等待 ${formatRunElapsed(ms)}`;
}

export interface NodeStatusVisual {
	/** 胶囊 / 徽标用的状态种类（components/status 的 StatusKind）。 */
	kind: StatusKind;
	/** 节点卡片状态点的样子。 */
	dot: "ok" | "running" | "queued" | "failed" | "skipped";
	label: string;
	/** 进入这个节点的连线是否流动（只有执行中）。 */
	flowing: boolean;
}

const VISUAL: Record<NodeRunState, NodeStatusVisual> = {
	pending: { kind: "queued", dot: "queued", label: "待执行", flowing: false },
	running: { kind: "running", dot: "running", label: "执行中", flowing: true },
	waiting: { kind: "warn", dot: "queued", label: "等待中", flowing: false },
	done: { kind: "ok", dot: "ok", label: "成功", flowing: false },
	failed: { kind: "danger", dot: "failed", label: "失败", flowing: false },
	skipped: { kind: "skipped", dot: "skipped", label: "已跳过", flowing: false },
	cancelled: { kind: "skipped", dot: "skipped", label: "已取消", flowing: false },
	stopped: { kind: "skipped", dot: "skipped", label: "已停止", flowing: false },
};

/** 节点运行状态 → 视觉（状态点、胶囊、连线是否流动）。 */
export function nodeStatusVisual(state: NodeRunState): NodeStatusVisual {
	return VISUAL[state];
}

/** 运行里能自动选中的节点：给了 `?node=` 就选它；否则 02-B 失败时选第一个失败的节点（画布高亮 + 检查器显示错误摘要）。 */
export interface RunFocusInput extends RunPhaseInput {
	readonly chains: readonly {
		readonly nodes: readonly { readonly node_id: string; readonly status: string }[];
	}[];
}

export function autoSelectedNode(run: RunFocusInput, requested?: string): string | null {
	if (requested) return requested;
	if (runMonitorPhase(run) !== "failed") return null;
	for (const chain of run.chains)
		for (const node of chain.nodes) if (node.status === "failed") return node.node_id;
	return null;
}
