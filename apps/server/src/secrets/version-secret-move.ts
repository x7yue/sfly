// 升级时把场景版本里 secret 参数的默认值搬成项目密钥（#503，ADR 0034）：版本里不再存 secret 的原值，默认值改成引用（`secret_ref`）。
// 这是 ADR 0029 明文允许的唯一一次改写版本。搬要用钥匙加密，所以放在启动时（`control-plane.ts`），开始服务之前做完。
// 每个场景一个事务（给场景行加排他锁，和保存版本互斥）。还有没搬的版本就是文档里还有 secret 参数写着默认值（新版本不允许写），
// 所以做到一半退出，下次启动接着做，搬过的场景不再动。
// 改写在库里的原始 JSON 上做，只换掉目标参数的 `default` 和 `secret_ref`：读文档时的解析会去掉已移除的字段（便签 `sticky_notes`，
// ADR 0028）、补上默认值，整份写回去就把这些历史内容改掉了。
import { isDeepStrictEqual } from "node:util";
import { eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/database.js";
import { orchestrations, orchestrationVersions } from "../db/schema.js";
import { projectSecrets } from "../db/vault-schema.js";
import { movedSecretName } from "./preset-secret-move.js";
import type { ProjectSecrets } from "./project-secrets.js";

/**
 * 文档里有没有写着默认值的 secret 参数（jsonpath，入口节点和子流程入口节点）。`default` 不是 JSON null 就算：lax 模式下比较会把数组
 * 拆成元素（`[]`、`[null]` 和 null 比不出来），所以看 `.type()`（它不拆数组）。
 */
const HAS_SECRET_DEFAULT = sql`${orchestrationVersions.document} @? '$.nodes[*] ? (@.kind == "entry" || @.kind == "subflow_entry").params[*] ? (@.secret == true && exists(@.default) && @.default.type() != "null")'`;

const hasValue = (value: unknown): boolean => value !== undefined && value !== null;

/** 一个搬出来的值：哪个参数名、什么值、搬成了哪个密钥。 */
export interface Moved {
	param: string;
	value: unknown;
	secret: string;
}

/** 库里的原始文档：只认这里要动的结构，别的字段原样带着。 */
interface RawDocument {
	nodes?: Array<
		{ kind?: unknown; params?: Array<Record<string, unknown>> } & Record<string, unknown>
	>;
}

/**
 * 把一份原始文档里 secret 参数的默认值换成引用：同一个参数名、同一个值（按 JSON 深比较）在这个场景的所有版本里用同一个密钥；
 * 新的值由 `adopt` 搬成一条密钥（名字「场景名-参数」，重名加序号）。只动目标参数的 `default`、`secret_ref` 两个字段，别的原样保留。
 * 返回换好的文档和换了几个；没有要换的时返回 undefined。
 */
export async function rewriteDocument(
	document: RawDocument,
	moved: Moved[],
	adopt: (param: string, value: unknown) => Promise<string>,
): Promise<{ document: RawDocument; count: number } | undefined> {
	let count = 0;
	const nodes = [];
	for (const node of document.nodes ?? []) {
		if ((node.kind !== "entry" && node.kind !== "subflow_entry") || !Array.isArray(node.params)) {
			nodes.push(node);
			continue;
		}
		const params = [];
		for (const param of node.params) {
			if (param.secret !== true || !hasValue(param.default) || typeof param.name !== "string") {
				params.push(param);
				continue;
			}
			const name = param.name;
			let found = moved.find((m) => m.param === name && isDeepStrictEqual(m.value, param.default));
			if (!found) {
				found = { param: name, value: param.default, secret: await adopt(name, param.default) };
				moved.push(found);
			}
			const { default: _, ...rest } = param;
			params.push({ ...rest, secret_ref: found.secret });
			count += 1;
		}
		nodes.push({ ...node, params });
	}
	return count > 0 ? { document: { ...document, nodes }, count } : undefined;
}

/** 搬一个场景的全部版本，返回改写了几个版本、换了几个默认值。 */
async function moveScenario(
	tx: Tx,
	orchestrationId: string,
	secrets: Pick<ProjectSecrets, "adopt">,
): Promise<{ versions: number; values: number }> {
	const [scenario] = await tx
		.select()
		.from(orchestrations)
		.where(eq(orchestrations.id, orchestrationId))
		.for("update");
	if (!scenario) return { versions: 0, values: 0 };
	// 原始 JSON（`::text`），不经读文档时的解析。
	const versions = await tx.execute<{
		id: string;
		raw: string;
		author: string;
		author_user_id: string | null;
	}>(sql`select id, document::text as raw, author, author_user_id from orchestration_versions
		where orchestration_id = ${orchestrationId} order by number`);
	const taken = new Set(
		(
			await tx
				.select({ name: projectSecrets.name })
				.from(projectSecrets)
				.where(eq(projectSecrets.projectId, scenario.projectId))
		).map((row) => row.name),
	);
	const moved: Moved[] = [];
	const done = { versions: 0, values: 0 };
	for (const version of versions.rows) {
		const rewritten = await rewriteDocument(
			JSON.parse(version.raw) as RawDocument,
			moved,
			async (param, value) => {
				const name = movedSecretName([scenario.name, param], taken);
				taken.add(name);
				// 最后设置的人记为第一个写下这个值的版本的作者。
				await secrets.adopt(tx, scenario.projectId, name, value, {
					name: version.author,
					userId: version.author_user_id,
				});
				return name;
			},
		);
		if (!rewritten) continue;
		await tx.execute(
			sql`update orchestration_versions set document = ${JSON.stringify(rewritten.document)}::jsonb
				where id = ${version.id}`,
		);
		done.versions += 1;
		done.values += rewritten.count;
	}
	return done;
}

/**
 * 搬完所有还有 secret 默认值的场景。返回这一次提交了几个场景（每个一个事务）、改写了几个版本、换了几个默认值（给启动日志用；
 * 只有数量，没有值）。
 */
export async function moveVersionSecrets(
	db: Db,
	secrets: Pick<ProjectSecrets, "adopt">,
): Promise<{ scenarios: number; versions: number; values: number }> {
	const pending = await db
		.selectDistinct({ id: orchestrationVersions.orchestrationId })
		.from(orchestrationVersions)
		.where(HAS_SECRET_DEFAULT);
	const total = { scenarios: 0, versions: 0, values: 0 };
	for (const { id } of pending) {
		const done = await db.transaction((tx) => moveScenario(tx, id, secrets));
		if (done.versions === 0) continue;
		total.scenarios += 1;
		total.versions += done.versions;
		total.values += done.values;
	}
	return total;
}
