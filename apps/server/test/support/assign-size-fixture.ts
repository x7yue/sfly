import { create, toBinary } from "@bufbuild/protobuf";
import { type AssignTask, ServerMessageSchema } from "@sfly/proto";
import pg from "pg";
import { echo, orchestration, param } from "./chains.js";

/** 一个节点 sink，输入 v0、v1……各是一个表达式；入口参数 p、q 是字符串。 */
export function sinkDocument(expressions: readonly string[]) {
	return orchestration(
		[
			[
				{ id: "entry", kind: "entry", params: [param("p"), param("q")] },
				echo("sink", Object.fromEntries(expressions.map((e, i) => [`v${i}`, e]))),
			],
		],
		[],
	);
}

export const REF_P = "${{ params.p }}";
export const REF_Q = "${{ params.q }}";

/** 收到的派发消息编码后的真实字节数（用收到的字段重新编码）。 */
export function assignMessageBytes(task: AssignTask): number {
	const { inputs: _inputs, ...assign } = task as AssignTask & { inputs?: unknown };
	return toBinary(
		ServerMessageSchema,
		create(ServerMessageSchema, { body: { case: "assign", value: assign } }),
	).byteLength;
}

export interface TaskRecord {
	id: string;
	status: string;
	attempt: number;
	inputs: Record<string, unknown> | null;
	error_kind: string | null;
	error_message: string | null;
}

/** 一次运行里某个节点的全部任务行（按尝试）。 */
export async function taskRows(
	databaseUrl: string,
	runId: string,
	nodeId: string,
): Promise<TaskRecord[]> {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		const { rows } = await client.query<TaskRecord>(
			"select id, status, attempt, inputs, error_kind, error_message from tasks where run_id = $1 and node_id = $2 order by attempt",
			[runId, nodeId],
		);
		return rows;
	} finally {
		await client.end();
	}
}

export async function queryRows<T extends Record<string, unknown>>(
	databaseUrl: string,
	sql: string,
	values: unknown[] = [],
): Promise<T[]> {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		return (await client.query<T>(sql, values)).rows;
	} finally {
		await client.end();
	}
}
