ALTER TABLE "node_packages" ADD COLUMN "published_session_id" uuid;--> statement-breakpoint
ALTER TABLE "pending_operations" ADD COLUMN "archive_size" bigint;