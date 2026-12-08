import pg from "pg";
import { vi } from "vitest";

export interface Statement {
	text: string;
	values: unknown[];
	/** 返回的行，每行按列的顺序。 */
	rows: unknown[][];
	/** 所有列的文本字节数之和。 */
	bytes: number;
}

function columns(result: pg.QueryResult, row: unknown): unknown[] {
	if (Array.isArray(row)) return row;
	return result.fields.map((field) => (row as Record<string, unknown>)[field.name]);
}

function textBytes(value: unknown): number {
	if (value === null || value === undefined) return 0;
	return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value));
}

/** 记下 `fn` 运行期间发出的每条语句和它真实返回的行。 */
export async function recordStatements<T>(
	fn: () => Promise<T>,
): Promise<{ value: T; statements: Statement[] }> {
	const statements: Statement[] = [];
	const original = pg.Client.prototype.query as (...args: unknown[]) => unknown;
	const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
		this: pg.Client,
		...args: unknown[]
	) {
		const out = original.apply(this, args);
		const config = args[0] as string | { text?: string; values?: unknown[] };
		const text = typeof config === "string" ? config : (config.text ?? "");
		const given = args[1] ?? (typeof config === "string" ? undefined : config.values);
		if (out instanceof Promise) {
			return out.then((result: pg.QueryResult) => {
				const rows = (result.rows ?? []).map((row) => columns(result, row));
				const cells = rows.flat();
				const bytes = cells.reduce<number>((sum, cell) => sum + textBytes(cell), 0);
				statements.push({ text, values: Array.isArray(given) ? given : [], rows, bytes });
				return result;
			});
		}
		return out;
	} as never);
	try {
		return { value: await fn(), statements };
	} finally {
		spy.mockRestore();
	}
}
