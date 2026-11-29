-- 飞书 Webhook 地址加密存放（#503）：升级前的行只有明文，启动时搬成密文、置空明文（src/feishu/webhook-vault.ts）。两列恰好有一列有值。
ALTER TABLE "feishu_bots" ALTER COLUMN "webhook_url" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "feishu_bots" ADD COLUMN "webhook_sealed" "bytea";--> statement-breakpoint
ALTER TABLE "feishu_bots" ADD CONSTRAINT "feishu_bots_webhook_one" CHECK (num_nonnulls("feishu_bots"."webhook_url", "feishu_bots"."webhook_sealed") = 1);
