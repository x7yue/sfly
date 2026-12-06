// 场景文档大小上限测试的夹具。
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { SizeEvent, SizeHooks } from "../../src/orchestrations/document-size.js";
import type { ApiClient } from "./api-client.js";
import type { TestControlPlane } from "./test-control-plane.js";

/** 测试里注入的上限。 */
export const SMALL_LIMIT = 6000;

/** 文档的大小。 */
export const bytesOf = (document: unknown): number => Buffer.byteLength(JSON.stringify(document));

/** 入口加一个包节点的文档，`url` 是节点的输入。 */
export const documentWithUrl = (url: string) => ({
	nodes: [
		{ id: "entry", kind: "entry", params: [], position: { x: 0, y: 0 } },
		{
			id: "pad",
			kind: "package",
			package: "http",
			node: "get",
			position: { x: 200, y: 0 },
			inputs: { url },
		},
	],
	edges: [{ from: "entry", to: "pad", kind: "chain" }],
	packages: { http: "1.0.0" },
	annotations: [],
});

/** 节点输入长度为 `pad` 的文档。 */
export const paddedDocument = (pad: number) => documentWithUrl("x".repeat(pad));

/** 记录大小事件，同时提供注入的 `SizeHooks`。 */
export class SizeProbe {
	events: SizeEvent[] = [];
	after: ((purpose: string) => Promise<void> | void) | undefined;
	readonly hooks: SizeHooks;

	constructor(limit?: number) {
		this.hooks = {
			...(limit === undefined ? {} : { limit }),
			probe: (event) => {
				this.events.push(event);
			},
			afterClearance: (purpose) => this.after?.(purpose),
		};
	}

	reset(): void {
		this.events = [];
		this.after = undefined;
	}

	/** 某一类事件。 */
	of<K extends SizeEvent["kind"]>(kind: K): Array<Extract<SizeEvent, { kind: K }>> {
		return this.events.filter(
			(event): event is Extract<SizeEvent, { kind: K }> => event.kind === kind,
		);
	}
}

/** 用直连库的连接做一件事。 */
export async function withDb<T>(
	cp: Pick<TestControlPlane, "database">,
	work: (client: pg.Client) => Promise<T>,
): Promise<T> {
	const client = new pg.Client({ connectionString: cp.database.url });
	await client.connect();
	try {
		return await work(client);
	} finally {
		await client.end();
	}
}

/** 直接写库给场景加一个版本，返回版本号。 */
export async function storeVersion(
	cp: Pick<TestControlPlane, "database">,
	scenario: string,
	document: unknown,
): Promise<number> {
	return withDb(cp, async (client) => {
		const { rows } = await client.query<{ head_version: number }>(
			"select head_version from orchestrations where id = $1",
			[scenario],
		);
		const number = (rows[0]?.head_version ?? 0) + 1;
		await client.query(
			`insert into orchestration_versions (id, orchestration_id, number, document, author, created_at)
			 values ($1, $2, $3, $4, 'fixture', now())`,
			[randomUUID(), scenario, number, JSON.stringify(document)],
		);
		await client.query("update orchestrations set head_version = $2 where id = $1", [
			scenario,
			number,
		]);
		return number;
	});
}

/** 场景的版本数。 */
export const versionRows = async (cp: Pick<TestControlPlane, "database">, scenario: string) =>
	withDb(cp, async (client) => {
		const { rows } = await client.query<{ n: number }>(
			"select count(*)::int as n from orchestration_versions where orchestration_id = $1",
			[scenario],
		);
		return rows[0]?.n ?? 0;
	});

/** 场景数。 */
export const scenarioRows = async (cp: Pick<TestControlPlane, "database">) =>
	withDb(cp, async (client) => {
		const { rows } = await client.query<{ n: number }>(
			"select count(*)::int as n from orchestrations",
		);
		return rows[0]?.n ?? 0;
	});

/** 场景最新版本的文档大小。 */
export async function headBytes(api: ApiClient, scenario: string): Promise<number> {
	const head = await api.getJson<{ document: unknown }>(`/orchestrations/${scenario}/head`);
	return bytesOf(head.document);
}

/** 返回按目标大小造文档的函数。 */
export async function calibrate(
	api: ApiClient,
): Promise<(n: number) => ReturnType<typeof paddedDocument>> {
	const id = await api.orchestrationWith(paddedDocument(0), "calibrate");
	const base = await headBytes(api, id);
	return (n) => {
		if (n < base) throw new Error(`文档至少 ${base} 字节`);
		return paddedDocument(n - base);
	};
}

export interface ProblemBody {
	error: { code: string; message: string; details?: unknown };
}

/** 响应的状态和错误体。 */
export async function problem(res: Response): Promise<{ status: number } & ProblemBody["error"]> {
	const body = (await res.json()) as ProblemBody;
	return { status: res.status, ...body.error };
}
