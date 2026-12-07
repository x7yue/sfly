// 模拟别的处理正在改某些行。
import pg from "pg";

export interface RowHold {
	/** 结束这个事务。可以重复调用。 */
	release(): Promise<void>;
}

/** `lockSql` 是占住这些行的那条语句。 */
export async function holdRows(
	databaseUrl: string,
	lockSql: string,
	params: unknown[] = [],
): Promise<RowHold> {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	let released = false;
	try {
		await client.query("begin");
		await client.query(lockSql, params);
	} catch (error) {
		await client.end().catch(() => {});
		throw error;
	}
	return {
		async release() {
			if (released) return;
			released = true;
			await client.query("rollback").catch(() => {});
			await client.end().catch(() => {});
		},
	};
}

/** 外层判据：超过 `ms` 还没结束就当红，不让用例自己挂住。 */
export function within<T>(ms: number, work: Promise<T>): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`没有在 ${ms} 毫秒内结束`)), ms);
	});
	return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
