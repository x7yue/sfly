-- 飞书机器人的名字项目内唯一（#502）：主键改成项目 + 名字；发送队列的消息记下发给哪个项目的机器人，投递按项目 + 名字找。
-- 回填：有运行的消息取运行的项目（投递一直按它找机器人）；没有运行的取同名机器人的项目（升级前名字全局唯一）；
-- 两样都没有的（运行和机器人都已删除，消息早已有结果）归默认项目：项目出现之前的数据都属于它。
ALTER TABLE "feishu_bots" DROP CONSTRAINT "feishu_bots_pkey";--> statement-breakpoint
ALTER TABLE "feishu_bots" ADD CONSTRAINT "feishu_bots_project_id_name_pk" PRIMARY KEY("project_id","name");--> statement-breakpoint
ALTER TABLE "feishu_messages" ADD COLUMN "project_id" text;--> statement-breakpoint
UPDATE "feishu_messages" m SET "project_id" = r."project_id" FROM "runs" r WHERE r."id" = m."run_id";--> statement-breakpoint
UPDATE "feishu_messages" m SET "project_id" = b."project_id" FROM "feishu_bots" b WHERE m."project_id" IS NULL AND b."name" = m."bot_name";--> statement-breakpoint
UPDATE "feishu_messages" SET "project_id" = 'default' WHERE "project_id" IS NULL;--> statement-breakpoint
ALTER TABLE "feishu_messages" ALTER COLUMN "project_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "feishu_messages" ADD CONSTRAINT "feishu_messages_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
DROP INDEX "feishu_messages_queued";--> statement-breakpoint
CREATE INDEX "feishu_messages_queued" ON "feishu_messages" USING btree ("project_id","bot_name","seq") WHERE "feishu_messages"."status" = 'queued';
