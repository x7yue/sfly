-- 先加列（升级之前的行是 null：还没把存下的 secret 值搬成项目密钥，启动时搬，#503），再设默认值（之后新建的行是 {}）。
ALTER TABLE "run_presets" ADD COLUMN "secret_refs" jsonb;--> statement-breakpoint
ALTER TABLE "run_presets" ALTER COLUMN "secret_refs" SET DEFAULT '{}'::jsonb;
