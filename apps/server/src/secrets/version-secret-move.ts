// 升级时把场景版本里 secret 参数的默认值搬成项目密钥（#503，ADR 0034）：版本里不再存 secret 的原值，默认值改成引用（`secret_ref`）。
// 这是 ADR 0029 明文允许的唯一一次改写版本。搬要用钥匙加密，所以放在启动时（`control-plane.ts`），开始服务之前做完。
// 每个场景一个事务（给场景行加排他锁，和保存版本互斥）。还有没搬的版本就是文档里还有 secret 参数写着默认值（新版本不允许写），
// 所以做到一半退出，下次启动接着做，搬过的场景不再动。
import { isDeepStrictEqual } from "node:util";
import type { StoredNode, StoredOrchestrationDocument } from "@sfly/schema";
import { asc, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/database.js";
import { orchestrations, orchestrationVersions } from "../db/schema.js";
import { projectSecrets } from "../db/vault-schema.js";
import { movedSecretName } from "./preset-secret-move.js";
import type { ProjectSecrets } from "./project-secrets.js";

/** 文档里有没有写着默认值的 secret 参数（jsonpath，入口节点和子流程入口节点）。 */
const HAS_SECRET_DEFAULT = sql`${orchestrationVersions.document} @? '$.nodes[*] ? (@.kind == "entry" || @.kind == "subflow_entry").params[*] ? (@.secret == true && exists(@.default) && @.default != null)'`;

const hasValue = (value: unknown): boolean => value !== undefined && value !== null;

/** 一个搬出来的值：哪个参数名、什么值、搬成了哪个密钥。 */
interface Moved {
	param: string;
	value: unknown;
	secret: string;
}

/**
 * 把一份文档里 secret 参数的默认值换成引用：同一个参数名、同一个值（按 JSON 深比较）在这个场景的所有版本里用同一个密钥；
 * 新的值由 `adopt` 搬成一条密钥（名字「场景名-参数」，重名加序号）。返回换好的文档；没有要换的时返回 undefined。
 */
export async function rewriteDocument(
	document: StoredOrchestrationDocument,
	moved: Moved[],
	adopt: (param: string, value: unknown) => Promise<string>,
): Promise<StoredOrchestrationDocument | undefined> {
	let changed = false;
	const nodes: StoredNode[] = [];
	for (const node of document.nodes) {
		if (node.kind !== "entry" && node.kind !== "subflow_entry") {
			nodes.push(node);
			continue;
		}
		const params = [];
		for (const param of node.params) {
			if (!param.secret || !hasValue(param.default)) {
				params.push(param);
				continue;
			}
			let found = moved.find(
				(m) => m.param === param.name && isDeepStrictEqual(m.value, param.default),
			);
			if (!found) {
				found = {
					param: param.name,
					value: param.default,
					secret: await adopt(param.name, param.default),
				};
				moved.push(found);
			}
			const { default: _, ...rest } = param;
			params.push({ ...rest, secret_ref: found.secret });
			changed = true;
		}
		nodes.push({ ...node, params } as StoredNode);
	}
	return changed ? { ...document, nodes } : undefined;
}

/** 搬一个场景的全部版本。 */
async function moveScenario(
	tx: Tx,
	orchestrationId: string,
	secrets: Pick<ProjectSecrets, "adopt">,
): Promise<void> {
	const [scenario] = await tx
		.select()
		.from(orchestrations)
		.where(eq(orchestrations.id, orchestrationId))
		.for("update");
	if (!scenario) return;
	const versions = await tx
		.select()
		.from(orchestrationVersions)
		.where(eq(orchestrationVersions.orchestrationId, orchestrationId))
		.orderBy(asc(orchestrationVersions.number));
	const taken = new Set(
		(
			await tx
				.select({ name: projectSecrets.name })
				.from(projectSecrets)
				.where(eq(projectSecrets.projectId, scenario.projectId))
		).map((row) => row.name),
	);
	const moved: Moved[] = [];
	for (const version of versions) {
		const rewritten = await rewriteDocument(version.document, moved, async (param, value) => {
			const name = movedSecretName([scenario.name, param], taken);
			taken.add(name);
			// 最后设置的人记为第一个写下这个值的版本的作者。
			await secrets.adopt(tx, scenario.projectId, name, value, {
				name: version.author,
				userId: version.authorUserId,
			});
			return name;
		});
		if (rewritten) {
			await tx
				.update(orchestrationVersions)
				.set({ document: rewritten })
				.where(eq(orchestrationVersions.id, version.id));
		}
	}
}

/** 搬完所有还有 secret 默认值的场景。 */
export async function moveVersionSecrets(
	db: Db,
	secrets: Pick<ProjectSecrets, "adopt">,
): Promise<void> {
	const pending = await db
		.selectDistinct({ id: orchestrationVersions.orchestrationId })
		.from(orchestrationVersions)
		.where(HAS_SECRET_DEFAULT);
	for (const { id } of pending) await db.transaction((tx) => moveScenario(tx, id, secrets));
}
