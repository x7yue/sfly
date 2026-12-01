import { drizzle } from "drizzle-orm/node-postgres";
import pg, { Pool } from "pg";

// @hit
const pool = new pg.Pool({ connectionString: "postgres://x" });
// @hit
const other = new Pool();
// @hit
export const db = drizzle(pool);
// @hit
export const withSchema = drizzle(other, { schema: {} });

export function raw(database: { pool: unknown; db: { $client: unknown } }, deps: { database: { pool: unknown } }) {
	// @hit
	const a = database.pool;
	// @hit
	const b = database.db.$client;
	// @hit
	const c = deps.database.pool;
	return [a, b, c];
}

export async function viaSession(own: {
	session: { transaction(work: () => Promise<void>, config?: object): Promise<void> };
	_: { session: { transaction(work: () => Promise<void>): Promise<void> } };
}) {
	// @hit
	await own.session.transaction(async () => {});
	// @hit
	await own._.session.transaction(async () => {}, {});
}
