import pg from "pg";

// @hit
export const pool = new pg.Pool({ connectionString: "postgres://x", max: 1 });
