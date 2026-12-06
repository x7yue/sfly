import type { SqlAllowEntry } from "./write-site-scan.js";

// 写入点扫描放行的「无法证明」的 SQL 片段：键是（文件，函数，片段的完整源码文本，次数）。
// 放行只放行「无法证明」，不放行文本命中：这些 SQL 的静态文本照样做 tasks/inputs、chain_instances/params 的检查。
// 片段文本变了、次数变了、或者函数里新增了没列在这里的片段，扫描都会报红，回到这里核对。
export const SQL_ALLOW: SqlAllowEntry[] = [
	// src/actions/task-actions.ts insertDetails：往 task_actions 插入明细行；column(…) 只生成 unnest(…) 的一个数组值参数，不碰 tasks / chain_instances。
	{
		file: "src/actions/task-actions.ts",
		fn: "insertDetails",
		text: "column((r) => r.id)",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "insertDetails",
		text: "column((r) => r.kind)",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "insertDetails",
		text: "column((r) => r.parent)",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "insertDetails",
		text: "column((r) => r.depth)",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "insertDetails",
		text: "column((r) => r.name)",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "insertDetails",
		text: "column((r) => json(r.fields))",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "insertDetails",
		text: "column((r) => iso(r.startedAt))",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "insertDetails",
		text: "column((r) => iso(r.agentStartedAt))",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "insertDetails",
		text: "column((r) => r.startMono)",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "insertDetails",
		text: "column((r) => iso(r.endedAt))",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "insertDetails",
		text: "column((r) => iso(r.agentEndedAt))",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "insertDetails",
		text: "column((r) => r.durationMs)",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "insertDetails",
		text: "column((r) => r.result)",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "insertDetails",
		text: "column((r) => r.reason)",
		count: 1,
	},
	// src/actions/task-actions.ts countNames：往 task_action_names 累加名字计数；column(…) 同上，是数组值参数。
	{
		file: "src/actions/task-actions.ts",
		fn: "countNames",
		text: "column(([name]) => name)",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "countNames",
		text: "column(([, c]) => c.stored)",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "countNames",
		text: "column(([, c]) => c.dropped?.count ?? 0)",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "countNames",
		text: "column(([, c]) => iso(c.dropped?.from ?? null))",
		count: 1,
	},
	{
		file: "src/actions/task-actions.ts",
		fn: "countNames",
		text: "column(([, c]) => iso(c.dropped?.agentFrom ?? null))",
		count: 1,
	},
	// src/engine/version-conflict.ts otherVersionsInUse：select distinct on … 只读查询；sql.join 的元素是常量集合逐个映射成的值参数。
	{
		file: "src/engine/version-conflict.ts",
		fn: "otherVersionsInUse",
		text: "sql.join( ON_AGENT.map((s) => sql`${s}`), sql`, `, )",
		count: 1,
	},
	// src/agents/legacy-agent-access.ts exists：select exists (…) 只读包装；query 是调用方传入的 sql 片段，调用方的模板各自受文本规则检查。
	{ file: "src/agents/legacy-agent-access.ts", fn: "exists", text: "query", count: 1 },
	// src/metrics/metric-retention.ts #sweep：对指标分区表（名字由日期生成）做表级操作、读 run_id、删分区；不碰 tasks / chain_instances。
	{
		file: "src/metrics/metric-retention.ts",
		fn: "#sweep",
		text: 'sql.raw(`lock table "${name}" in access exclusive mode`)',
		count: 1,
	},
	{
		file: "src/metrics/metric-retention.ts",
		fn: "#sweep",
		text: 'sql.raw(`select distinct run_id from "${name}"`)',
		count: 1,
	},
	{
		file: "src/metrics/metric-retention.ts",
		fn: "#sweep",
		text: 'sql.raw(`drop table "${name}"`)',
		count: 1,
	},
	// src/metrics/metric-retention.ts #ensure：创建指标分区表（名字和边界都来自日期）；不碰 tasks / chain_instances。
	{
		file: "src/metrics/metric-retention.ts",
		fn: "#ensure",
		text: "sql.raw( `create table if not exists \"${partitionName(day)}\" partition of ${PARENT} ` + `for values from ('${from.toISOString()}') to ('${to.toISOString()}') ` + \"with (toast_tuple_target = 128)\", )",
		count: 1,
	},
	// src/metrics/task-metrics.ts attempt：往 metric_segments 插入指标段；sql.param(…) 是数组值参数。
	{
		file: "src/metrics/task-metrics.ts",
		fn: "attempt",
		text: "sql.param(segment.map((p) => p.t - start.t))",
		count: 1,
	},
	{
		file: "src/metrics/task-metrics.ts",
		fn: "attempt",
		text: "sql.param(agentOffsets(segment))",
		count: 1,
	},
	{ file: "src/metrics/task-metrics.ts", fn: "attempt", text: "sql.param(values)", count: 1 },
	{ file: "src/metrics/task-metrics.ts", fn: "attempt", text: "sql.param(mins)", count: 1 },
	{ file: "src/metrics/task-metrics.ts", fn: "attempt", text: "sql.param(maxs)", count: 1 },
	// src/metrics/metric-queries.ts #recent：读 metric_series / metric_segments；sql.join 的元素是指标名值参数。
	{
		file: "src/metrics/metric-queries.ts",
		fn: "#recent",
		text: "sql.join( short.map((name) => sql`${name}`), sql`, `, )",
		count: 1,
	},
	// src/metrics/metric-queries.ts #bucketize：读 metric_segments；summarized 是同函数里的局部 sql 条件片段（只含时间列和值参数），sql.join 的元素是指标名值参数。
	{ file: "src/metrics/metric-queries.ts", fn: "#bucketize", text: "summarized", count: 5 },
	{
		file: "src/metrics/metric-queries.ts",
		fn: "#bucketize",
		text: "sql.join( names.map((n) => sql`${n}`), sql`, `, )",
		count: 1,
	},
	// src/secrets/history-content.ts maskMetrics：对 metric_series / metric_segments 打码改名；sql.param(taskIds) 是数组值参数。
	{
		file: "src/secrets/history-content.ts",
		fn: "maskMetrics",
		text: "sql.param(taskIds)",
		count: 2,
	},
];
