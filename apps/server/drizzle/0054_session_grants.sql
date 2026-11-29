CREATE TABLE "session_agents" (
	"session_id" uuid NOT NULL,
	"project_id" text NOT NULL,
	"agent_name" text NOT NULL,
	CONSTRAINT "session_agents_session_id_agent_name_pk" PRIMARY KEY("session_id","agent_name")
);--> statement-breakpoint
CREATE TABLE "session_feishu_bots" (
	"session_id" uuid NOT NULL,
	"project_id" text NOT NULL,
	"bot_name" text NOT NULL,
	CONSTRAINT "session_feishu_bots_session_id_bot_name_pk" PRIMARY KEY("session_id","bot_name")
);--> statement-breakpoint
CREATE TABLE "session_scenarios" (
	"session_id" uuid NOT NULL,
	"project_id" text NOT NULL,
	"orchestration_id" uuid NOT NULL,
	CONSTRAINT "session_scenarios_session_id_orchestration_id_pk" PRIMARY KEY("session_id","orchestration_id")
);--> statement-breakpoint
ALTER TABLE "orchestrations" ADD COLUMN "session_id" uuid;--> statement-breakpoint
-- 勾选表的组合外键指向 agents、feishu_bots 的 (name, project_id)：唯一约束要在外键之前建好（drizzle 生成时排在最后，手动挪到这里）。
ALTER TABLE "agents" ADD CONSTRAINT "agents_name_project" UNIQUE("name","project_id");--> statement-breakpoint
ALTER TABLE "feishu_bots" ADD CONSTRAINT "feishu_bots_name_project" UNIQUE("name","project_id");--> statement-breakpoint
ALTER TABLE "session_agents" ADD CONSTRAINT "session_agents_session_fk" FOREIGN KEY ("session_id","project_id") REFERENCES "public"."sessions"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session_agents" ADD CONSTRAINT "session_agents_agent_fk" FOREIGN KEY ("agent_name","project_id") REFERENCES "public"."agents"("name","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session_feishu_bots" ADD CONSTRAINT "session_feishu_bots_session_fk" FOREIGN KEY ("session_id","project_id") REFERENCES "public"."sessions"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session_feishu_bots" ADD CONSTRAINT "session_feishu_bots_bot_fk" FOREIGN KEY ("bot_name","project_id") REFERENCES "public"."feishu_bots"("name","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session_scenarios" ADD CONSTRAINT "session_scenarios_session_fk" FOREIGN KEY ("session_id","project_id") REFERENCES "public"."sessions"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session_scenarios" ADD CONSTRAINT "session_scenarios_orchestration_fk" FOREIGN KEY ("orchestration_id","project_id") REFERENCES "public"."orchestrations"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "session_agents_agent" ON "session_agents" USING btree ("agent_name");--> statement-breakpoint
CREATE INDEX "session_feishu_bots_bot" ON "session_feishu_bots" USING btree ("bot_name");--> statement-breakpoint
CREATE INDEX "session_scenarios_orchestration" ON "session_scenarios" USING btree ("orchestration_id");--> statement-breakpoint
ALTER TABLE "orchestrations" ADD CONSTRAINT "orchestrations_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "orchestrations_session" ON "orchestrations" USING btree ("session_id") WHERE "orchestrations"."session_id" is not null;