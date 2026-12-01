import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";

// 造连接池和 db 实例的地方本身：不拦。
const pool = new pg.Pool({ connectionString: "postgres://x" });
export const db = drizzle(pool);
export const client = db.$client;
