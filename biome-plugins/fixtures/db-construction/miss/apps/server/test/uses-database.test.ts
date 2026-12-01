// 测试里拿 openDatabase 返回的连接池写造数据的 SQL：它本身是 CheckedPool，不拦（database-pool、client 只管 apps/server/src）。
export async function seed(database: { pool: { query(sql: string): Promise<unknown> } }) {
	await database.pool.query("select 1");
}
