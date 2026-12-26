import type { PanelTab } from "./run-link";

/**
 * 运行监控检查器的两个页签（#1403 切片 2，D-13）：旧的底部面板有五个页签
 * （日志 / 动作 / 尝试 / 输入输出 / 产物），新页把它们收进左下的日志抽屉与检查器这两个页签。
 * 日志抽屉是常驻的画布内面板，「日志」页签不再占检查器的位置。
 */
export type InspectorTab = "run" | "io";

export const INSPECTOR_TABS: readonly { id: InspectorTab; label: string }[] = [
	{ id: "run", label: "运行" },
	{ id: "io", label: "输入输出" },
];

/** 旧页签在新页里的去处：日志抽屉，或检查器的某个页签。 */
export type LegacyDestination = { kind: "drawer" } | { kind: "tab"; tab: InspectorTab };

/**
 * 旧底部面板页签的对照表（PR 说明与 legacyTabTargets 的单一来源）：
 * - logs → 日志抽屉（跟随 / 停读 / 回到最新；完整日志页仍从抽屉头进入）；
 * - actions、attempts → 检查器「运行」；
 * - io、artifacts → 检查器「输入输出」。
 */
const DESTINATIONS: Record<PanelTab, LegacyDestination> = {
	logs: { kind: "drawer" },
	actions: { kind: "tab", tab: "run" },
	attempts: { kind: "tab", tab: "run" },
	io: { kind: "tab", tab: "io" },
	artifacts: { kind: "tab", tab: "io" },
};

/** 旧页签在新页里落到哪里。 */
export function legacyDestination(tab: PanelTab): LegacyDestination {
	return DESTINATIONS[tab];
}
