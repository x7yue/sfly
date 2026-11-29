-- 待批准的操作（#496）：会话令牌越权、可以批准的写请求存成一条，人批准后由控制面以批准人的身份重新执行（src/pending-operations/）。
CREATE TABLE "pending_operations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"session_id" uuid NOT NULL,
	"requested_by_user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"method" text NOT NULL,
	"path" text NOT NULL,
	"body" jsonb,
	"route" text NOT NULL,
	"params" jsonb NOT NULL,
	"request_hash" text NOT NULL,
	"reason" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"decided_by_user_id" uuid,
	"decided_at" timestamp with time zone,
	"result_status" integer,
	"result_body" jsonb,
	"outcome" text,
	CONSTRAINT "pending_operations_kind" CHECK ("pending_operations"."kind" in ('scenario', 'cancel_run', 'agent', 'publish')),
	CONSTRAINT "pending_operations_status" CHECK ("pending_operations"."status" in ('pending', 'executing', 'succeeded', 'failed', 'rejected', 'expired', 'void'))
);
--> statement-breakpoint
ALTER TABLE "pending_operations" ADD CONSTRAINT "pending_operations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_operations" ADD CONSTRAINT "pending_operations_requested_by_user_id_users_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_operations" ADD CONSTRAINT "pending_operations_decided_by_user_id_users_id_fk" FOREIGN KEY ("decided_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_operations" ADD CONSTRAINT "pending_operations_session_fk" FOREIGN KEY ("session_id","project_id") REFERENCES "public"."sessions"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pending_operations_same_request" ON "pending_operations" USING btree ("session_id","request_hash") WHERE "pending_operations"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "pending_operations_session" ON "pending_operations" USING btree ("session_id","created_at");--> statement-breakpoint
CREATE INDEX "pending_operations_project" ON "pending_operations" USING btree ("project_id","created_at");