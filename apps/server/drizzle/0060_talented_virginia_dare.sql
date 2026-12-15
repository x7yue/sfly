ALTER TABLE "agents" ADD COLUMN "host_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "host_measured_at" timestamp with time zone;