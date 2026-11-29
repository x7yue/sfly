// 平台管理员看整个部署的状态（`/admin`，只认平台管理员，`auth/access-rules.ts` 的 ACCOUNT_ROUTES）。
import { adminApi } from "@sfly/schema";
import type { FastifyInstance } from "fastify";
import type { HistoryRuns } from "../secrets/history-runs.js";
import { contractRoute } from "./contract-route.js";

export function registerAdminRoutes(
	app: FastifyInstance,
	{ historyRuns }: { historyRuns: Pick<HistoryRuns, "progress"> },
): void {
	// 历史运行后台迁移的进度（#503）：按库里数出来，加上这次启动以来失败过的运行。
	contractRoute(app, adminApi.secretMigration, async () => {
		const p = await historyRuns.progress();
		return {
			migrated: p.migrated,
			pending: p.pending,
			running: p.running,
			held: p.held,
			held_by: p.heldBy.map((h) => ({
				project: h.project,
				agent: h.agent,
				runs: h.runs,
				online: h.online,
				last_seen_at: h.lastSeenAt?.toISOString() ?? null,
			})),
			failed_runs: p.failedRuns,
			failures: p.failures,
			last_failure: p.lastFailure && {
				run_id: p.lastFailure.runId,
				reason: p.lastFailure.reason,
				at: p.lastFailure.at.toISOString(),
			},
		};
	});
}
