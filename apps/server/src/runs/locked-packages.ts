import {
	lockedVersion,
	type PackageMetadata,
	type StoredOrchestrationDocument,
} from "@sfly/schema";
import type { Db, Tx } from "../db/database.js";
import { findPackageVersion } from "../packages/package-repository.js";
import type { ProjectId } from "../projects/project-id.js";

/**
 * 文档里节点用到的节点包、按锁定的版本取元信息（包名 → 元信息；控制面没有这个版本的不在里面）。
 * 每个用到的包名只查一次；没有节点用到的包不查。
 */
export async function lockedPackages(
	db: Db | Tx,
	project: ProjectId,
	doc: StoredOrchestrationDocument,
	session: string | null,
): Promise<Map<string, PackageMetadata>> {
	const used = new Set<string>();
	for (const node of doc.nodes) if (node.kind === "package") used.add(node.package);
	const locked = new Map<string, PackageMetadata>();
	for (const name of used) {
		const version = lockedVersion(doc.packages, name);
		if (version === undefined) continue;
		const published = await findPackageVersion(db, project, name, version, { session });
		if (published) locked.set(name, published.metadata);
	}
	return locked;
}
