-- 0040 把写入时打码之前的运行里、派发过的尝试一律记成了已离手（released_at），其中有的其实还在 Agent 手上（运行被取消或结束时
-- Agent 还没交还）。历史运行的后台迁移（#503，src/secrets/history-runs.ts）要等每次尝试真正离手才做：撤回这些标记，由 Agent 重连时的
-- Hello（没列出的尝试已经不在它手上）和结果的 Ack 照 #505 的规则重新记下（src/engine/released.ts）。迁移在启动时、Agent 连上之前执行。
UPDATE "tasks" SET "released_at" = NULL FROM "runs" WHERE "runs"."id" = "tasks"."run_id" AND NOT "runs"."masked_on_write" AND "tasks"."lease_expires_at" IS NOT NULL;
