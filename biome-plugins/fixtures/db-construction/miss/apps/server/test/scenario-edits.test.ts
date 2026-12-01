import pg from "pg";

// 已有的测试：在事务之外改几行造数据，放行（规则开头写了原因）。
export const pool = new pg.Pool({ connectionString: "postgres://x", max: 1 });
