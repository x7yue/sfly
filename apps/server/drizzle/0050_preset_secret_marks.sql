ALTER TABLE "run_presets" ADD COLUMN "secret_params" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
-- 存量的预设（#893）：预设里有值的名字，满足任一条就标上：
-- 1. 这个场景任何一个版本里入口声明它为 secret（包括最新版本里已经改成普通或删掉的）；
-- 2. 这个场景没有任何版本声明过它（源场景删掉参数之后才复制出来的副本：升级前它因为不在声明里一直打码，保守标上）。
-- 标不上的：副本里的预设，名字在副本自己的版本里只声明过普通参数、只在复制之前的源场景版本里声明过 secret（升级说明里写了）。
UPDATE "run_presets" AS p SET "secret_params" = coalesce((
	SELECT array_agg(k ORDER BY k)
	FROM jsonb_object_keys(p."values") AS k
	WHERE EXISTS (
			SELECT 1
			FROM "orchestration_versions" AS v,
				jsonb_array_elements(v."document"->'nodes') AS node,
				jsonb_array_elements(coalesce(node->'params', '[]'::jsonb)) AS param
			WHERE v."orchestration_id" = p."orchestration_id"
				AND node->>'kind' = 'entry'
				AND param->>'name' = k
				AND param->>'secret' = 'true'
		)
		OR NOT EXISTS (
			SELECT 1
			FROM "orchestration_versions" AS v,
				jsonb_array_elements(v."document"->'nodes') AS node,
				jsonb_array_elements(coalesce(node->'params', '[]'::jsonb)) AS param
			WHERE v."orchestration_id" = p."orchestration_id"
				AND node->>'kind' = 'entry'
				AND param->>'name' = k
		)
), '{}');
