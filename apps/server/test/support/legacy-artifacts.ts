import pg from "pg";

/**
 * 把一个已上传的产物在库里改成别的名字：造「升级前存下的旧名字」（#700 之后上传时拒绝的名字，库里已有的不动）。
 * 只改名字那一列，文件还在原来的位置：下载按库里的路径找文件，照常能下。
 */
export async function renameArtifact(
	databaseUrl: string,
	taskId: string,
	from: string,
	to: string,
): Promise<void> {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		const { rowCount } = await client.query(
			"update artifacts set name = $3 where task_id = $1 and name = $2",
			[taskId, from, to],
		);
		if (rowCount !== 1) throw new Error(`任务 ${taskId} 没有名为 ${from} 的产物`);
	} finally {
		await client.end();
	}
}

/**
 * 把一个场景最新版本的文档在库里改掉（`change` 拿到文档、原地改）：造「升级前存下的旧名字」（#714/#936 之后保存时拒绝的显示名称、
 * 注释框标题这类，库里已有的不动）。
 */
export async function editHeadDocument(
	databaseUrl: string,
	orchestrationId: string,
	change: (document: {
		nodes: Record<string, unknown>[];
		annotations?: Record<string, unknown>[];
	}) => void,
): Promise<void> {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		const { rows } = await client.query(
			`select v.id, v.document from orchestration_versions v join orchestrations o
			on o.id = v.orchestration_id and v.number = o.head_version where o.id = $1`,
			[orchestrationId],
		);
		const [row] = rows as { id: string; document: Parameters<typeof change>[0] }[];
		if (!row) throw new Error(`场景 ${orchestrationId} 没有版本`);
		change(row.document);
		await client.query("update orchestration_versions set document = $2 where id = $1", [
			row.id,
			JSON.stringify(row.document),
		]);
	} finally {
		await client.end();
	}
}

/** 把一个场景的名称和说明在库里改掉：造「升级前存下的旧名字」（#714 之后新建、改名时拒绝的名称，库里已有的不动）。 */
export async function renameScenarioInDb(
	databaseUrl: string,
	orchestrationId: string,
	name: string,
	description?: string,
): Promise<void> {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		const { rowCount } = await client.query(
			"update orchestrations set name = $2, description = coalesce($3, description) where id = $1",
			[orchestrationId, name, description ?? null],
		);
		if (rowCount !== 1) throw new Error(`没有场景 ${orchestrationId}`);
	} finally {
		await client.end();
	}
}

/** 把一个运行预设的名称（和说明）在库里改掉：造「升级前存下的旧名字」（#714 之后新建、改名时拒绝的名称）。 */
export async function renamePresetInDb(
	databaseUrl: string,
	presetId: string,
	name: string,
	description?: string,
	updatedBy?: string,
): Promise<void> {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		const { rowCount } = await client.query(
			"update run_presets set name = $2, description = coalesce($3, description), updated_by = coalesce($4, updated_by) where id = $1",
			[presetId, name, description ?? null, updatedBy ?? null],
		);
		if (rowCount !== 1) throw new Error(`没有运行预设 ${presetId}`);
	} finally {
		await client.end();
	}
}
