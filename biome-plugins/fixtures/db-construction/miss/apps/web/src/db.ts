import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";

// 控制面以外：不管。
export const db = drizzle(new pg.Pool());
