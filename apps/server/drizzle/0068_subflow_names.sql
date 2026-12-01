-- 子流程名称回填（#436 CODE-11，ADR 0016）：存量场景版本里没有名称字段的子流程入口，名称填成它的节点 ID。
-- 之前读取时就是拿节点 ID 当名称，所以回填之后显示、停止子流程按名称选择都和回填之前一样；回填之后名称是必填的字段。
-- 只改缺名称的版本（按 jsonpath 筛，别的版本不重写），节点顺序和其他字段不动；再执行一遍时没有要改的行，结果不变。
UPDATE "orchestration_versions" AS v SET "document" = jsonb_set(v."document", '{nodes}', (
	SELECT jsonb_agg(
		CASE
			WHEN node->>'kind' = 'subflow_entry' AND NOT node ? 'name'
				THEN node || jsonb_build_object('name', node->'id')
			ELSE node
		END
		ORDER BY position
	)
	FROM jsonb_array_elements(v."document"->'nodes') WITH ORDINALITY AS t(node, position)
))
WHERE v."document" @? '$.nodes[*] ? (@.kind == "subflow_entry" && !exists(@.name))';
