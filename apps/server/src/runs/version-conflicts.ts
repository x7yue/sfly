import { lockedVersion, type StoredOrchestrationDocument } from "@sfly/schema";
import { agentFor } from "../engine/chain.js";
import type { ProjectId } from "../projects/project-id.js";

/** 预检阻断的一次版本冲突：哪个项目、哪台 Agent、哪个节点包的哪个版本，和给用户的说明。 */
export interface VersionConflict {
	projectId: ProjectId;
	agentName: string;
	package: string;
	version: string;
	message: string;
}

/**
 * 预检的问题里版本冲突的那些：按问题指到的节点得出 Agent、节点包和版本（`preflight.ts` 的 `versionsInUseProblems`）。
 * 先按问题码筛；有这样的问题才按节点 ID 建一张表，同一个 ID 取第一个节点。
 */
export function versionConflicts(
	projectId: ProjectId,
	doc: StoredOrchestrationDocument,
	problems: readonly { code: string; message: string; node_id?: string }[],
): VersionConflict[] {
	const inUse = problems.filter((p) => p.code === "package_version_in_use");
	if (inUse.length === 0) return [];
	const nodes = new Map<string, StoredOrchestrationDocument["nodes"][number]>();
	for (const n of doc.nodes) {
		const id = n.id;
		if (!nodes.has(id)) nodes.set(id, n);
	}
	return inUse.flatMap((p) => {
		const node = p.node_id === undefined ? undefined : nodes.get(p.node_id);
		if (node?.kind !== "package") return [];
		return [
			{
				projectId,
				agentName: agentFor(doc, node),
				package: node.package,
				version: lockedVersion(doc.packages, node.package) ?? "",
				message: p.message,
			},
		];
	});
}
