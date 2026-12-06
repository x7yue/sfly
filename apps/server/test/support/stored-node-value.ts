import pg from "pg";

/**
 * 绕过所有入口，把场景最新版本里节点 `nodeId` 的 `section`（`inputs` 或 `params`）下的 `key` 直接写进库里：
 * 模拟已经存在的版本。控制面缓存过版本文档的话，改完要重启它。
 */
export async function storeNodeValue(
	databaseUrl: string,
	orchestrationId: string,
	nodeId: string,
	section: "inputs" | "params",
	key: string,
	value: unknown,
): Promise<void> {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		const { rows } = await client.query<{
			id: string;
			document: { nodes: Array<Record<string, unknown> & { id: string }> };
		}>(
			"select id, document from orchestration_versions where orchestration_id = $1 order by number desc limit 1",
			[orchestrationId],
		);
		const row = rows[0];
		if (!row) throw new Error(`场景 ${orchestrationId} 没有版本`);
		const node = row.document.nodes.find((n) => n.id === nodeId);
		if (!node) throw new Error(`场景 ${orchestrationId} 的版本里没有节点 ${nodeId}`);
		const target = (node[section] ?? {}) as Record<string, unknown>;
		target[key] = value;
		node[section] = target;
		await client.query("update orchestration_versions set document = $1 where id = $2", [
			JSON.stringify(row.document),
			row.id,
		]);
	} finally {
		await client.end();
	}
}
