-- 任务记下运行所在的项目（#502）：Agent 的身份是项目 + 名字，派发、租约、心跳、结果和上报的归属都按 (project_id, agent_name) 找任务。
-- 升级前的任务按运行回填（每个任务都有运行）；组合外键保证之后写的任务的项目恒等于运行的项目。
ALTER TABLE "tasks" ADD COLUMN "project_id" text;--> statement-breakpoint
UPDATE "tasks" t SET "project_id" = r."project_id" FROM "runs" r WHERE r."id" = t."run_id";--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "project_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_id_project" UNIQUE("id","project_id");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_run_project_fk" FOREIGN KEY ("run_id","project_id") REFERENCES "public"."runs"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
DROP INDEX "tasks_unreleased";--> statement-breakpoint
DROP INDEX "tasks_agent_status";--> statement-breakpoint
CREATE INDEX "tasks_unreleased" ON "tasks" USING btree ("project_id","agent_name") WHERE "tasks"."lease_expires_at" is not null and "tasks"."released_at" is null;--> statement-breakpoint
CREATE INDEX "tasks_agent_status" ON "tasks" USING btree ("project_id","agent_name","status");
