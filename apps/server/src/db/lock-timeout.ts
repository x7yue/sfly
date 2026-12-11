// 数据库的「等锁超时」判断，写入路径上通用：PostgreSQL 的 `lock_not_available`（沿着 `cause` 找：drizzle 把数据库错误包了一层）。
export function isLockTimeout(error: unknown): boolean {
	for (let e: unknown = error; e instanceof Error; e = e.cause) {
		if ((e as { code?: unknown }).code === "55P03") return true;
	}
	return false;
}
