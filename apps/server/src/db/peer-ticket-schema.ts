// 能力端口票据的签名钥匙（#504）：Ed25519，私钥用保险库钥匙（`secrets.key`）加密后存在库里。
import { customType, pgTable, text, timestamp } from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/**
 * 一把钥匙：`activates_at` 起用它签新票据（轮换时先公布、过一会儿再启用）；`retires_at` 之后从公布的公钥里去掉
 * （它签过的票据都过期了），之前一直公布。`agents/peer-tickets.ts` 管它们。
 */
export const peerTicketKeys = pgTable("peer_ticket_keys", {
	kid: text("kid").primaryKey(),
	publicKey: bytea("public_key").notNull(),
	sealedPrivateKey: bytea("sealed_private_key").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
	activatesAt: timestamp("activates_at", { withTimezone: true }).notNull(),
	retiresAt: timestamp("retires_at", { withTimezone: true }),
});
