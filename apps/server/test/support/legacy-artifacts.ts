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
