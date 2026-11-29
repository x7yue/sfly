import { z } from "zod";
import { endpoint, Timestamp } from "./contract.js";

/** 平台管理员看整个部署的状态（约定见 ./contract.ts）：不属于任何项目，只认平台管理员。 */

/** 历史运行后台迁移的进度（#503，ADR 0029「迁移与过渡」）。 */
export const SecretMigrationView = z.object({
	/** 已经是写入时打码的运行：#505 之后的新运行和已经迁移过的。 */
	migrated: z.number().int(),
	/** 还没迁移、已经满足条件的运行（已结束、每次尝试都离开了 Agent 之手）：后台会接着做。 */
	pending: z.number().int(),
	/** 还没迁移、还在跑的运行：结束、每次尝试都离手之后才做。 */
	running: z.number().int(),
	/** 还没迁移、已结束、但有尝试还在 Agent 手上的运行：等那台 Agent 重连（Hello 里没再列出这次尝试）或结果被确认。 */
	held: z.number().int(),
	/**
	 * `held` 在等哪些 Agent：每台挡住了几个运行、此刻在不在线、最后一次连着的时间（没有这台 Agent 的记录时为空）。一直不重连的 Agent
	 * 挡住的运行永远等不到：停用、吊销凭据都不能证明它交还了尝试（恢复之后它会接着上报），所以只列出来。
	 */
	held_by: z.array(
		z.object({
			project: z.string(),
			agent: z.string(),
			runs: z.number().int(),
			online: z.boolean(),
			last_seen_at: Timestamp.nullable(),
		}),
	),
	/** 控制面这次启动以来迁移失败过、还没成功的运行数（每轮都会再试）。 */
	failed_runs: z.number().int(),
	/** 这些运行合计失败了几次。 */
	failures: z.number().int(),
	/** 最近一次失败：哪个运行、什么原因（不含参数的值）、什么时候。 */
	last_failure: z.object({ run_id: z.string(), reason: z.string(), at: Timestamp }).nullable(),
});
export type SecretMigrationView = z.infer<typeof SecretMigrationView>;

export const adminApi = {
	secretMigration: endpoint({
		method: "GET",
		path: "/admin/secret-migration",
		summary: "历史运行改成写入时打码的进度（平台管理员）",
		effect: "read",
		resource: { kind: "account", target: "collection" },
		client: false,
		key: ["admin", "secret-migration"],
		response: SecretMigrationView,
	}),
};
