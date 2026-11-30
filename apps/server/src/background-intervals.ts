// 控制面后台的定期任务（control-plane.ts 里的 `periodic`）各自默认隔多久跑一次，和部署者设的最短间隔
// （`SFLY_BACKGROUND_MIN_INTERVAL_SECONDS`，选项 `backgroundMinIntervalMs`，#961）。
import { REFRESH_MS } from "./agents/peer-tickets.js";

/** 各个定期任务默认的间隔（毫秒）。 */
export const BACKGROUND_INTERVALS_MS = {
	/** 会话的到期兜底、开始排队的会话。 */
	session: 60_000,
	/** 能力端口票据的公钥推给在线的 Agent。 */
	peerKey: REFRESH_MS,
	/** 工作台够不够得着项目外 Agent 的能力端口。 */
	exposure: 30_000,
	/** 任务租约过期和排队超时。 */
	sweep: 250,
	/** 日志、产物、指标的保留期清理。 */
	retention: 60_000,
	/** 历史运行的后台迁移。 */
	historyRuns: 60_000,
	/** 指标写入。 */
	metricFlush: 1000,
	/** 飞书发送队列的兜底。 */
	feishu: 1000,
} as const;

/** 一个定期任务实际的间隔：`intervalMs`，但不短于最短间隔（没设时不限）。 */
export const backgroundInterval = (intervalMs: number, minIntervalMs: number | undefined): number =>
	Math.max(intervalMs, minIntervalMs ?? 0);
