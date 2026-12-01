// 加密存放的东西和加密它们的钥匙的指纹（#505、#503，ADR 0029「密钥」）：运行的加密副本、项目密钥；钥匙本身在数据目录的文件里，不在库里。
import { sql } from "drizzle-orm";
import {
	check,
	customType,
	pgTable,
	smallint,
	text,
	timestamp,
	unique,
	uuid,
} from "drizzle-orm/pg-core";
import type { ProjectId } from "../projects/project-id.js";
import { projects, users } from "./identity-schema.js";
import { runs } from "./run-schema.js";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/** 数据目录里钥匙文件的指纹，只有一行：启动时和文件对照，丢了或换了就拒绝启动（`secrets/vault-key.ts`）。 */
export const vaultKey = pgTable(
	"vault_key",
	{
		id: smallint("id").primaryKey().default(1),
		fingerprint: text("fingerprint").notNull(),
	},
	(t) => [check("vault_key_single", sql`${t.id} = 1`)],
);

/** 运行的加密副本（`secrets/run-vault.ts`）：原值集合、secret 参数的原值、原样输出；运行删除时一起删。 */
export const runVaults = pgTable("run_vaults", {
	runId: uuid("run_id")
		.primaryKey()
		.references(() => runs.id, { onDelete: "cascade" }),
	sealed: bytea("sealed").notNull(),
});

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/**
 * 项目密钥（#503，ADR 0029「密钥」）：长期存放的原值只在这里，加密存放（`secrets/project-secrets.ts`，附加数据是密钥 ID）。
 * 名字在项目内唯一；没有任何接口读回原值，只能整个替换。
 */
export const projectSecrets = pgTable(
	"project_secrets",
	{
		id: uuid("id").primaryKey(),
		projectId: text("project_id")
			.$type<ProjectId>()
			.notNull()
			.references(() => projects.id),
		name: text("name").notNull(),
		sealed: bytea("sealed").notNull(),
		createdAt: timestamptz("created_at").notNull(),
		updatedAt: timestamptz("updated_at").notNull(),
		/** 最后设置它的人的昵称。 */
		updatedBy: text("updated_by").notNull(),
		updatedByUserId: uuid("updated_by_user_id").references(() => users.id),
	},
	(t) => [unique("project_secrets_name").on(t.projectId, t.name)],
);
