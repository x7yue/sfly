// 节点包归档在控制面数据目录里的位置（#502）：按项目分一层，两个项目各有一个同名同版本的包时文件不会撞在一起。
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, rmdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/database.js";
import { nodePackages } from "../db/schema.js";
import { type ProjectId, parseProjectId } from "../projects/project-id.js";

/** 归档相对数据目录的路径。名字和版本由 schema 约束（不含路径分隔符），项目 ID 也一样，可以直接拼进路径。 */
export const archivePath = (project: ProjectId, name: string, version: string): string =>
	join("packages", project, name, `${version}.sflypkg`);

/** 迁移 packages_per_project 之前的路径：`packages/<名>/<版本>.sflypkg`。 */
const legacyArchivePath = (name: string, version: string): string =>
	join("packages", name, `${version}.sflypkg`);

/**
 * 这一行记录的路径能不能当作这个版本的归档来搬：旧布局的路径，或者别的项目下的新布局路径（行的项目被直接改过库，文件还在原项目下）。
 * 别的值（异常记录）可能指向不是归档的文件，返回 undefined，不动它。
 */
function knownArchivePath(filePath: string, name: string, version: string): string | undefined {
	if (filePath === legacyArchivePath(name, version)) return filePath;
	const parts = filePath.split("/");
	const project = parts.length === 4 ? parseProjectId(parts[1] ?? "") : undefined;
	return project !== undefined && filePath === archivePath(project, name, version)
		? filePath
		: undefined;
}

/** 一个没搬成的版本和原因。 */
export interface ArchiveMoveFailure {
	project: ProjectId;
	name: string;
	version: string;
	reason: string;
}

export interface ArchiveMoveResult {
	moved: number;
	failed: ArchiveMoveFailure[];
	/** 搬空的旧目录删不掉的原因（不影响归档，只进日志）。 */
	cleanup: string[];
}

const sha256Of = (path: string): Promise<string> =>
	new Promise((resolve, reject) => {
		const hash = createHash("sha256");
		createReadStream(path)
			.on("data", (chunk) => hash.update(chunk))
			.on("error", reject)
			.on("end", () => resolve(hash.digest("hex")));
	});

const exists = (path: string): Promise<boolean> =>
	stat(path).then(
		() => true,
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return false;
			throw error;
		},
	);

/** 把旧位置（迁移 packages_per_project 之前的 `packages/<名>/<版本>.sflypkg`）的归档逐个搬到 {@link archivePath}：只认旧布局的路径，搬之前和中断后重跑时都核对 sha256，先改名文件再改行；失败的列出来由调用方让启动失败。 */
export async function moveArchivesToProjectLayout(
	db: Db,
	dataDir: string,
): Promise<ArchiveMoveResult> {
	// 库还没执行迁移 packages_per_project（只含旧迁移的库上启动）：主键还不分项目，归档留在旧布局。
	const { rows: pk } = await db.execute<{ applied: boolean }>(
		sql`select exists (select 1 from pg_constraint where conrelid = to_regclass('node_packages') and contype = 'p' and conname = 'node_packages_project_id_name_version_pk') as applied`,
	);
	if (!pk[0]?.applied) return { moved: 0, failed: [], cleanup: [] };
	const rows = await db
		.select({
			project: nodePackages.projectId,
			name: nodePackages.name,
			version: nodePackages.version,
			filePath: nodePackages.filePath,
			sha256: nodePackages.sha256,
		})
		.from(nodePackages);
	const result: ArchiveMoveResult = { moved: 0, failed: [], cleanup: [] };
	const emptied = new Set<string>();
	for (const row of rows) {
		const target = archivePath(row.project, row.name, row.version);
		if (row.filePath === target) continue;
		const legacy = knownArchivePath(row.filePath, row.name, row.version) ?? "";
		const from = join(dataDir, legacy);
		const to = join(dataDir, target);
		try {
			if (legacy === "") {
				throw new Error(
					`记录的路径 ${row.filePath} 不是这个版本的归档路径（${legacyArchivePath(row.name, row.version)}，或某个项目下的 packages/<项目>/${row.name}/${row.version}.sflypkg），没有动它`,
				);
			}
			if (await exists(to)) {
				if (await exists(from))
					throw new Error(`新位置 ${target} 已经有文件，旧位置 ${legacy} 的也还在`);
				const actual = await sha256Of(to);
				if (actual !== row.sha256) {
					throw new Error(
						`新位置 ${target} 的文件 sha256 是 ${actual}，和记录的 ${row.sha256} 不一致`,
					);
				}
			} else {
				if (!(await exists(from))) throw new Error(`旧位置 ${legacy} 没有文件`);
				// 先核对再搬：内容不对（备份不完整）的留在原处，补好文件重启就能接着搬。
				const actual = await sha256Of(from);
				if (actual !== row.sha256) {
					throw new Error(
						`旧位置 ${legacy} 的文件 sha256 是 ${actual}，和记录的 ${row.sha256} 不一致`,
					);
				}
				await mkdir(dirname(to), { recursive: true });
				await rename(from, to);
			}
			await db
				.update(nodePackages)
				.set({ filePath: target })
				.where(
					and(
						eq(nodePackages.projectId, row.project),
						eq(nodePackages.name, row.name),
						eq(nodePackages.version, row.version),
						eq(nodePackages.filePath, row.filePath),
					),
				);
			result.moved += 1;
			emptied.add(dirname(from));
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			result.failed.push({ project: row.project, name: row.name, version: row.version, reason });
		}
	}
	// 旧的 `packages/<名>/` 搬空了就删掉；还有别的文件（没搬成的、不是归档的）就留着，别的错误进日志。
	for (const dir of emptied) {
		await rmdir(dir).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST" && error.code !== "ENOENT") {
				result.cleanup.push(`删不掉搬空的旧目录 ${dir}：${error.message}`);
			}
		});
	}
	return result;
}

/** 启动时搬归档的结果写成一行说明；有没搬成的时，这一行是启动失败的原因。 */
export function describeArchiveMove({ moved, failed }: ArchiveMoveResult): string {
	const head = `sfly: 节点包归档搬到按项目分的路径（#502）：搬了 ${moved} 个`;
	if (failed.length === 0) return head;
	const list = failed.map((f) => `${f.project}/${f.name}@${f.version}：${f.reason}`).join("；");
	return `${head}，${failed.length} 个没搬成，处理好之后重启：${list}`;
}
