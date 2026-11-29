ALTER TABLE "feishu_bots" ALTER COLUMN "webhook_url" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "feishu_bots" ADD COLUMN "webhook_sealed" "bytea";--> statement-breakpoint
ALTER TABLE "feishu_bots" ADD CONSTRAINT "feishu_bots_webhook_one" CHECK (num_nonnulls("feishu_bots"."webhook_url", "feishu_bots"."webhook_sealed") = 1);