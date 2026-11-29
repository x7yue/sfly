import { cp as copy, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { defaultMigrationsDir, openDatabase } from "../../src/db/database.js";
import { makeTempDir } from "./temp-dir.js";

/** drizzle 迁移文件里语句之间的分隔。 */
export const STATEMENT_BREAKPOINT = "--> statement-breakpoint";

/**
 * 迁移目录的一份临时副本（调用方用完删除）：日志里只留编号不大于 `upTo` 的迁移，模拟旧版控制面的库；
 * `edit` 可以改某个迁移文件的内容（例如在末尾加一条会失败的语句，模拟迁移中途出错）。
 */
export async function migrationsCopy(
	options: { upTo?: number; edit?: Record<string, (sql: string) => string> } = {},
): Promise<string> {
	const dir = await makeTempDir("sfly-migrations-");
	await copy(defaultMigrationsDir, dir, { recursive: true });
	if (options.upTo !== undefined) {
		const journalPath = join(dir, "meta", "_journal.json");
		const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
			entries: { idx: number }[];
		};
		const upTo = options.upTo;
		journal.entries = journal.entries.filter((e) => e.idx <= upTo);
		await writeFile(journalPath, JSON.stringify(journal));
	}
	for (const [file, change] of Object.entries(options.edit ?? {})) {
		const path = join(dir, file);
		await writeFile(path, change(await readFile(path, "utf8")));
	}
	return dir;
}

/**
 * 在只含旧迁移的库上启动当前的控制面时，启动就会读写、旧迁移里却没有的表（`registerSharedAgentToken` 读写
 * `agent_credentials`，`bootstrapFirstAdmin` 数 `users`，派发一次任务时 `mintTaskCredential` 写 `api_tokens`，
 * 路径里写了项目的请求在访问检查里核对 `projects` 里有这个项目，#488）：补一个只有列、没有外键的占位（`users` 只留 `id`，
 * 启动只数行；`projects` 只留 `id`、`workbench_agent`（触发前的预检读它，#497）和默认项目这一行；`api_tokens` 列和真表一致，只是没有约束）。
 * 升级前要删掉（{@link dropStartupStubs}），由真正的迁移来建。
 */
export const STARTUP_STUB_SQL = `CREATE TABLE "users" ("id" uuid PRIMARY KEY NOT NULL);
--> statement-breakpoint
CREATE TABLE "projects" ("id" text PRIMARY KEY NOT NULL, "workbench_agent" text);
--> statement-breakpoint
INSERT INTO "projects" ("id") VALUES ('default');
--> statement-breakpoint
CREATE TABLE "agent_credentials" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"project_id" text NOT NULL,
	"agent_name" text,
	"prefix" text,
	"token_hash" text NOT NULL UNIQUE,
	"user_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "api_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"prefix" text NOT NULL,
	"token_hash" text NOT NULL UNIQUE,
	"user_id" uuid,
	"project_id" text,
	"session_id" uuid,
	"task_id" uuid,
	"issued_by_user_id" uuid,
	"agent_credential_id" uuid,
	"scopes" text[] NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone
);`;

/** 把 {@link STARTUP_STUB_SQL} 接在迁移目录里最后一个迁移的末尾。 */
export async function appendStartupStubs(dir: string): Promise<void> {
	const journal = JSON.parse(await readFile(join(dir, "meta", "_journal.json"), "utf8")) as {
		entries: { tag: string }[];
	};
	const last = join(dir, `${journal.entries.at(-1)?.tag}.sql`);
	await writeFile(
		last,
		`${await readFile(last, "utf8")}${STATEMENT_BREAKPOINT}\n${STARTUP_STUB_SQL}`,
	);
}

/** 升级之前删掉占位表，让真正的迁移来建。 */
export async function dropStartupStubs(databaseUrl: string): Promise<void> {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		await client.query('drop table "api_tokens"');
		await client.query('drop table "agent_credentials"');
		await client.query('drop table "users"');
		await client.query('drop table "projects"');
	} finally {
		await client.end();
	}
}

const STUB_MARK = "sfly-test-stub";

/** 一个占位：`stubbed` 查它是不是占位（返回一列布尔值 `stub`），`create` 建好并打上标记，`drop` 删掉。 */
interface StartupStub {
	migration: string;
	stubbed: string;
	create: string;
	drop: string;
}

/** 一张占位表：表上打标记。 */
const tableStub = (
	migration: string,
	table: string,
	create: string,
	drop: string,
): StartupStub => ({
	migration,
	stubbed: `select coalesce(obj_description(to_regclass('public.${table}'), 'pg_class') = '${STUB_MARK}', false) as stub`,
	create: `${create}; COMMENT ON TABLE "${table}" IS '${STUB_MARK}'`,
	drop,
});

/** 当前的控制面启动时就要读的表和列，和建它们的迁移：旧迁移目录里没有这条迁移时补占位。 */
const STARTUP_TABLES: StartupStub[] = [
	// 加密副本的两张表（`secrets/vault-key.ts`）。
	tableStub(
		"0044_run_vaults",
		"vault_key",
		`CREATE TABLE "vault_key" ("id" smallint PRIMARY KEY DEFAULT 1, "fingerprint" text NOT NULL);
			CREATE TABLE "run_vaults" ("run_id" uuid PRIMARY KEY, "sealed" bytea NOT NULL)`,
		'drop table "run_vaults"; drop table "vault_key"',
	),
	// 能力端口票据的签名钥匙（`agents/peer-tickets.ts`，#504）。
	tableStub(
		"0052_peer_ticket_keys",
		"peer_ticket_keys",
		`CREATE TABLE "peer_ticket_keys" ("kid" text PRIMARY KEY, "public_key" bytea NOT NULL,
			"sealed_private_key" bytea NOT NULL, "created_at" timestamptz NOT NULL,
			"activates_at" timestamptz NOT NULL, "retires_at" timestamptz)`,
		'drop table "peer_ticket_keys"',
	),
	// 待批准的操作（#496）：启动时把上次留在「执行中」的记成失败（`PendingOperations.recover`），钥匙的检查看有没有加密的请求体。
	tableStub(
		"0064_pending_operations",
		"pending_operations",
		`CREATE TABLE "pending_operations" ("id" uuid PRIMARY KEY, "session_id" uuid NOT NULL,
			"status" text NOT NULL, "outcome" text, "body_sealed" bytea)`,
		'drop table "pending_operations"',
	),
	// 项目密钥（`secrets/vault-key.ts` 判断库里有没有加密过的东西时读它，#503）。
	tableStub(
		"0053_project_secrets",
		"project_secrets",
		`CREATE TABLE "project_secrets" ("id" uuid PRIMARY KEY, "project_id" text NOT NULL,
			"name" text NOT NULL, "sealed" bytea NOT NULL, "created_at" timestamptz NOT NULL,
			"updated_at" timestamptz NOT NULL, "updated_by" text NOT NULL, "updated_by_user_id" uuid)`,
		'drop table "project_secrets"',
	),
	{
		// 运行预设引用的项目密钥：启动时找还没把 secret 值搬成项目密钥的预设（`secrets/preset-secret-move.ts`，#503）。
		// 有 `run_presets` 的目录补一列（默认 `{}`：没有要搬的），更早的目录补一张只有这两列的表。
		migration: "0056_preset_secret_refs",
		stubbed: `select coalesce(obj_description(to_regclass('public.run_presets'), 'pg_class') = '${STUB_MARK}'
			or col_description(to_regclass('public.run_presets'),
				(select attnum from pg_attribute where attrelid = to_regclass('public.run_presets') and attname = 'secret_refs'))
				= '${STUB_MARK}', false) as stub`,
		create: `DO $$ BEGIN
			IF to_regclass('public.run_presets') IS NULL THEN
				CREATE TABLE "run_presets" ("id" uuid PRIMARY KEY, "secret_refs" jsonb);
				COMMENT ON TABLE "run_presets" IS '${STUB_MARK}';
			ELSE
				ALTER TABLE "run_presets" ADD COLUMN "secret_refs" jsonb DEFAULT '{}'::jsonb;
				COMMENT ON COLUMN "run_presets"."secret_refs" IS '${STUB_MARK}';
			END IF;
		END $$`,
		drop: `DO $$ BEGIN
			IF obj_description(to_regclass('public.run_presets'), 'pg_class') = '${STUB_MARK}' THEN
				DROP TABLE "run_presets";
			ELSE
				ALTER TABLE "run_presets" DROP COLUMN "secret_refs";
			END IF;
		END $$`,
	},
	{
		// 飞书机器人的 Webhook 地址密文：启动时看库里有没有加密过的地址、把明文搬成密文（`feishu/webhook-vault.ts`，#503；
		// 搬的时候读项目和名字）。有 `feishu_bots` 的目录补一列（0032 之前的目录还补上项目这一列），更早的目录补一张只有这几列的表。
		migration: "0062_feishu_webhook_sealed",
		stubbed: `select coalesce(obj_description(to_regclass('public.feishu_bots'), 'pg_class') = '${STUB_MARK}'
			or col_description(to_regclass('public.feishu_bots'),
				(select attnum from pg_attribute where attrelid = to_regclass('public.feishu_bots') and attname = 'webhook_sealed'))
				= '${STUB_MARK}', false) as stub`,
		create: `DO $$ BEGIN
			IF to_regclass('public.feishu_bots') IS NULL THEN
				CREATE TABLE "feishu_bots" ("name" text PRIMARY KEY, "project_id" text NOT NULL DEFAULT 'default',
					"webhook_url" text, "webhook_sealed" bytea);
				COMMENT ON TABLE "feishu_bots" IS '${STUB_MARK}';
			ELSE
				ALTER TABLE "feishu_bots" ADD COLUMN "webhook_sealed" bytea;
				COMMENT ON COLUMN "feishu_bots"."webhook_sealed" IS '${STUB_MARK}';
				IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.feishu_bots')
					AND attname = 'project_id' AND NOT attisdropped) THEN
					ALTER TABLE "feishu_bots" ADD COLUMN "project_id" text NOT NULL DEFAULT 'default';
					COMMENT ON COLUMN "feishu_bots"."project_id" IS '${STUB_MARK}';
				END IF;
			END IF;
		END $$`,
		drop: `DO $$ BEGIN
			IF obj_description(to_regclass('public.feishu_bots'), 'pg_class') = '${STUB_MARK}' THEN
				DROP TABLE "feishu_bots";
			ELSE
				ALTER TABLE "feishu_bots" DROP COLUMN "webhook_sealed";
				IF col_description(to_regclass('public.feishu_bots'), (SELECT attnum FROM pg_attribute
					WHERE attrelid = to_regclass('public.feishu_bots') AND attname = 'project_id' AND NOT attisdropped))
					= '${STUB_MARK}' THEN
					ALTER TABLE "feishu_bots" DROP COLUMN "project_id";
				END IF;
			END IF;
		END $$`,
	},
];

/**
 * 当前的控制面启动时就要读的表和列（{@link STARTUP_TABLES}）。在没有建它们的迁移的旧迁移目录上启动时，先按这个目录迁移，
 * 再补带标记的占位；换回有这些迁移的目录之前删掉占位，由真正的迁移来建。
 */
export async function prepareStartupTables(
	databaseUrl: string,
	dir: string | undefined,
): Promise<void> {
	const journal = JSON.parse(
		await readFile(join(dir ?? defaultMigrationsDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { tag: string }[] };
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		for (const stub of STARTUP_TABLES) {
			const { rows } = await client.query<{ stub: boolean }>(stub.stubbed);
			if (rows[0]?.stub) await client.query(stub.drop);
		}
		const missing =
			dir === undefined
				? []
				: STARTUP_TABLES.filter((stub) => !journal.entries.some((e) => e.tag === stub.migration));
		if (missing.length === 0) return;
		const opened = openDatabase(databaseUrl, () => {}, dir);
		try {
			await opened.migrate();
		} finally {
			await opened.close();
		}
		for (const stub of missing) await client.query(stub.create);
	} finally {
		await client.end();
	}
}
