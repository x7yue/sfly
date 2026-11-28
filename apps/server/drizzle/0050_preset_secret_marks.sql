ALTER TABLE "run_presets" ADD COLUMN "secret_params" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
-- 存量的预设：这个场景任何一个版本里入口声明为 secret 的名字（包括最新版本里已经没有的），预设里有值的都标上（#893）。
-- 标不上的：副本里的预设，名字只在复制之前的源场景版本里声明过 secret、副本自己的版本里从没有（升级说明里写了）。
UPDATE "run_presets" AS p SET "secret_params" = coalesce((
	SELECT array_agg(DISTINCT param->>'name' ORDER BY param->>'name')
	FROM "orchestration_versions" AS v,
		jsonb_array_elements(v."document"->'nodes') AS node,
		jsonb_array_elements(coalesce(node->'params', '[]'::jsonb)) AS param
	WHERE v."orchestration_id" = p."orchestration_id"
		AND node->>'kind' = 'entry'
		AND param->>'secret' = 'true'
		AND p."values" ? (param->>'name')
), '{}');
