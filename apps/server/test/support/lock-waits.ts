// 并发测试用来把先后顺序定住的判断：某个会话是不是已经停在「我这个持锁连接」的锁上。只看被这一个进程号挡住的会话
// （PostgreSQL 的 pg_blocking_pids），别的测试库、别的测试的等待者进不来，也不用匹配查询的文字。
import type pg from "pg";

/** 这个连接的进程号（拿它去问谁被它挡住）。 */
export async function backendPid(client: Pick<pg.Client, "query">): Promise<number> {
	const { rows } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
	const pid = rows[0]?.pid;
	if (pid === undefined) throw new Error("读不到连接的进程号");
	return pid;
}

/**
 * 正在等进程 `holder` 手里的锁的会话个数，包括排在等它的会话后面、间接等它的（同一行上的第二个等待者等的是第一个等待者）。
 * `observer` 不能在事务里（事务里的 pg_stat_activity 是事务开始时的快照，不会变），也不能就是持锁的那个连接。
 */
export async function blockedBy(
	observer: Pick<pg.Client, "query">,
	holder: number,
): Promise<number> {
	const { rows } = await observer.query<{ n: number }>(
		`with recursive waiting(pid) as (
			select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))
			union
			select a.pid from pg_stat_activity a, waiting w where w.pid = any(pg_blocking_pids(a.pid))
		) select count(*)::int as n from waiting`,
		[holder],
	);
	return rows[0]?.n ?? 0;
}
