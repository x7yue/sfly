// 旧版控制面阶段的迁移目录（只含加标签之前的迁移）和它要补上的列、表：指标数据的升级测试（task-metrics.test.ts）用。
import { cp as copy, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultMigrationsDir } from "../../src/db/database.js";
import { appendStartupStubs } from "./migrations.js";
import { makeTempDir } from "./temp-dir.js";

/**
 * 旧版阶段要建默认项目的项目管理员和他的个人令牌（#494 之后不带凭据的请求一律 401）：启动占位里的 `users` 只有 `id`、`projects` 只有 `id` 和 `workbench_agent`，
 * 补上真表的列，再加成员表（`TestAccounts` 写它们）。升级前和启动占位一起删掉，由真正的迁移来建。
 */
const SIGNING_STUB_SQL = `ALTER TABLE "users" ADD COLUMN "login_name" text NOT NULL, ADD COLUMN "display_name" text NOT NULL,
	ADD COLUMN "password_hash" text, ADD COLUMN "disabled_at" timestamp with time zone,
	ADD COLUMN "is_platform_admin" boolean DEFAULT false NOT NULL, ADD COLUMN "external_identity" text,
	ADD COLUMN "created_at" timestamp with time zone NOT NULL;
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "display_name" text, ADD COLUMN "created_at" timestamp with time zone;
--> statement-breakpoint
CREATE TABLE "project_members" (
	"project_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	PRIMARY KEY ("project_id", "user_id")
);`;

/** drizzle 迁移文件里语句之间的分隔。 */
const STATEMENT_BREAKPOINT = "--> statement-breakpoint";

/** 0012 之后的迁移加在当前代码会读写的表上的列：表名、列名、类型。 */
export const LATER_COLUMNS: [string, string, string][] = [
	["runs", "secrets_withheld", "boolean DEFAULT false NOT NULL"],
	["runs", "secret_refs", "jsonb DEFAULT '{}'::jsonb NOT NULL"],
	["node_packages", "session_id", "uuid"],
	["tasks", "metric_series_capped", "boolean DEFAULT false NOT NULL"],
	["agents", "clock_offset_ms", "bigint"],
	["agents", "clock_offset_measured_at", "timestamp with time zone"],
	["metric_series", "first_agent_at", "timestamp with time zone"],
	["metric_series", "last_agent_at", "timestamp with time zone"],
	["metric_segments", "agent_offsets", "bigint[]"],
	["tasks", "start_clock_offset_ms", "bigint"],
	["tasks", "start_clock_offset_measured_at", "timestamp with time zone"],
	["tasks", "end_clock_offset_ms", "bigint"],
	["tasks", "end_clock_offset_measured_at", "timestamp with time zone"],
	["orchestrations", "run_notify_bot", "text"],
	["orchestrations", "run_notify_trigger", "text DEFAULT 'failed' NOT NULL"],
	["orchestrations", "run_notify_title", "text DEFAULT '' NOT NULL"],
	["orchestrations", "run_notify_note", "text DEFAULT '' NOT NULL"],
	["runs", "notification_bot", "text"],
	["runs", "notification_not_sent", "text"],
	["runs", "masked_on_write", "boolean DEFAULT false NOT NULL"],
	["runs", "secrets_oversize", "boolean DEFAULT false NOT NULL"],
	["runs", "vault_deleted_at", "timestamp with time zone"],
	["runs", "late_reports_dropped", "integer DEFAULT 0 NOT NULL"],
	["tasks", "abandoned_at", "timestamp with time zone"],
	["tasks", "released_at", "timestamp with time zone"],
	["tasks", "referenced_feishu_bots", "text[] DEFAULT '{}' NOT NULL"],
	["tasks", "log_agent_seq", "bigint DEFAULT 0 NOT NULL"],
	["tasks", "project_id", "text"],
	["runs", "triggered_via", "text"],
	["runs", "cancel_requested_via", "text"],
	["orchestration_versions", "author_via", "text"],
	["runs", "preset_id", "uuid"],
	["runs", "preset_name", "text"],
	["runs", "preset_params", "jsonb"],
	["orchestrations", "focus_items", "jsonb DEFAULT '[]'::jsonb NOT NULL"],
	["orchestrations", "focus_edit", "jsonb"],
	["tasks", "log_issues", "jsonb"],
	["tasks", "action_details", "integer DEFAULT 0 NOT NULL"],
	["tasks", "action_rev", "bigint DEFAULT 0 NOT NULL"],
	["tasks", "action_capped", "boolean DEFAULT false NOT NULL"],
	["tasks", "error_location", "text"],
	// 0032（用户与项目，ADR 0029）：根资源的项目，和身份列旁的用户 ID、令牌。当前代码写根资源时都写 project_id。
	["orchestrations", "project_id", "text DEFAULT 'default' NOT NULL"],
	["agents", "project_id", "text DEFAULT 'default' NOT NULL"],
	["agents", "disabled_at", "timestamp with time zone"],
	["agents", "last_auth_kind", "text"],
	["feishu_bots", "project_id", "text DEFAULT 'default' NOT NULL"],
	["node_packages", "project_id", "text DEFAULT 'default' NOT NULL"],
	["node_packages", "published_by", "text"],
	["node_packages", "published_by_user_id", "uuid"],
	["node_packages", "published_token", "text"],
	["node_packages", "published_session_id", "uuid"],
	["orchestration_versions", "author_user_id", "uuid"],
	["orchestration_versions", "author_token", "text"],
	["runs", "project_id", "text DEFAULT 'default' NOT NULL"],
	["runs", "triggered_by_user_id", "uuid"],
	["runs", "triggered_token", "text"],
	["runs", "cancel_requested_by_user_id", "uuid"],
	["runs", "cancel_requested_token", "text"],
	// 0036（经哪个会话，#547）：运行和场景版本记着会话。当前代码触发运行、保存版本时都写 session_id。
	["runs", "session_id", "uuid"],
	["orchestration_versions", "session_id", "uuid"],
	// 0044、0060（会话的勾选，#495）。
	["orchestrations", "session_id", "uuid"],
	["runs", "granted_agents", "text[]"],
	["run_quotas", "outputs_bytes", "bigint DEFAULT 0 NOT NULL"],
	["runs", "purge_started_at", "timestamp with time zone"],
];

/**
 * 0012 之后的迁移新建、当前代码会读写的表：表名和建表的迁移文件（保存场景时的静态检查读 feishu_bots，运行视图和 Agent 列表读 task_action_summaries，任务的动作明细读 task_actions、task_action_names，运行的节点输入记账读写 run_quotas）。
 * 只取文件里提到这张表的语句：同一个文件里加在别的表上的列在 {@link LATER_COLUMNS} 里。
 */
export const LATER_TABLES: [string, string][] = [
	["feishu_bots", "0018_feishu_bots.sql"],
	["task_action_summaries", "0026_action_summaries.sql"],
	["task_actions", "0029_action_details.sql"],
	["task_action_names", "0029_action_details.sql"],
	["run_quotas", "0071_run_quotas.sql"],
];

/**
 * 只含加标签之前（0000–0011）的迁移的目录，模拟旧版控制面。旧版控制面阶段跑的仍是当前代码，它会读写
 * 之后的迁移加的列和新建的表，所以在这里先补上（{@link LATER_COLUMNS}、{@link LATER_TABLES}），升级前再删掉，
 * 由真正的迁移重新加上。
 */
export async function migrationsBeforeLabels(): Promise<string> {
	const dir = await makeTempDir("sfly-migrations-");
	await copy(defaultMigrationsDir, dir, { recursive: true });
	const journalPath = join(dir, "meta", "_journal.json");
	const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
		entries: { idx: number; tag: string }[];
	};
	journal.entries = journal.entries.filter((e) => e.idx <= 11);
	await writeFile(journalPath, JSON.stringify(journal));
	const last = join(dir, `${journal.entries.at(-1)?.tag}.sql`);
	// 先建表、再加列：LATER_COLUMNS 里有加在 LATER_TABLES 的表上的列（feishu_bots.project_id）。
	const added = [
		...LATER_COLUMNS.map(
			([table, column, type]) => `ALTER TABLE "${table}" ADD COLUMN "${column}" ${type};`,
		),
		// 当前代码按项目 + 名字登记 Agent（#502，`on conflict (project_id, name)`）：给它一个唯一索引，删 project_id 列时跟着删掉。
		'CREATE UNIQUE INDEX "agents_project_name_stub" ON "agents" ("project_id", "name");',
	];
	const created = await Promise.all(
		LATER_TABLES.map(async ([table, file]) =>
			(await readFile(join(defaultMigrationsDir, file), "utf8"))
				.split(STATEMENT_BREAKPOINT)
				.filter((statement) => statement.includes(`"${table}"`))
				.join(STATEMENT_BREAKPOINT),
		),
	);
	await writeFile(
		last,
		`${await readFile(last, "utf8")}${STATEMENT_BREAKPOINT}\n${[...created, ...added].join(`\n${STATEMENT_BREAKPOINT}\n`)}`,
	);
	// 当前代码启动时读写的 agent_credentials：旧迁移里没有，补一个占位，升级前删掉。
	await appendStartupStubs(dir);
	// 旧版阶段的请求要带凭据（#494）：把用户的占位补成真表的列、加上成员表，建得出用户、成员和令牌。
	await writeFile(
		last,
		`${await readFile(last, "utf8")}${STATEMENT_BREAKPOINT}\n${SIGNING_STUB_SQL}`,
	);
	return dir;
}
