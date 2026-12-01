import { CheckedPool } from "../db/transaction-context.js";

// 名字像的别的东西：自己的类、别的对象上的 pool、不是 $client 的属性。
export const pool = new CheckedPool({ connectionString: "postgres://x" });
export function read(options: { pool: number; client: string }, worker: { pool: string[] }) {
	return [options.pool, options.client, worker.pool];
}

// 业务里的 session 字段（助手会话、令牌所属的会话）：不拦，只拦会话上调 transaction。
export function sessionOf(token: { session: { id: string; transactionId: string } | null }) {
	return token.session?.id ?? token.session?.transactionId;
}
