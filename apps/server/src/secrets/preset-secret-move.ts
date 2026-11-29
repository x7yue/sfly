// 升级时把运行预设里存的 secret 值搬成项目密钥（#503，ADR 0034）：预设里不再存 secret 的值，按 secret 对待的参数只能引用密钥。
// 搬要用钥匙加密，不能写成 SQL 迁移，所以放在启动时：钥匙打开之后、开始服务之前（`control-plane.ts`）。
// 每个预设一个事务；`run_presets.secret_refs` 为空（null）的行是还没搬的，搬完写上引用（没有要搬的也写上 `{}`），所以做到一半退出，
// 下次启动接着做，做过的不再做。
import type { ParamDeclaration } from "@sfly/schema";
import { and, eq, isNull } from "drizzle-orm";
import type { Db, Tx } from "../db/database.js";
import { orchestrations, runPresets } from "../db/schema.js";
import { projectSecrets } from "../db/vault-schema.js";
import { headDeclarations } from "../presets/preset-store.js";
import type { ProjectId } from "../projects/project-id.js";
import type { ProjectSecrets } from "./project-secrets.js";

/** 密钥名的上限（码点），和 `SecretName` 一致。 */
const NAME_MAX = 64;

/**
 * 搬出来的密钥的名字：「场景名-预设名-参数」，不合密钥名规则的字符换成 `_`，最长 64 个字符；项目里已经有这个名字时加 `-2`、`-3`……
 * （加了序号也不超过 64 个字符，截掉的是前面的部分的末尾）。
 */
export function movedSecretName(
	scenario: string,
	preset: string,
	param: string,
	taken: ReadonlySet<string>,
): string {
	const base = [...`${scenario}-${preset}-${param}`.replace(/[^\p{L}\p{N}_.-]/gu, "_")];
	const first = base.slice(0, NAME_MAX).join("");
	if (!taken.has(first)) return first;
	for (let n = 2; ; n++) {
		const suffix = `-${n}`;
		const name = base.slice(0, NAME_MAX - suffix.length).join("") + suffix;
		if (!taken.has(name)) return name;
	}
}

/**
 * 这个预设里要搬的参数名：按 secret 对待的值（和升级前读取时打码的判断一致）——值存下时是 secret 的（标记，ADR 0033）、最新版本里声明为
 * secret 的、已不在声明里的（升级前读取时一律打码，保守地都搬）。按名字排序，搬出来的名字和序号是确定的。
 */
export function namesToMove(
	preset: { values: Record<string, unknown>; secretParams: readonly string[] },
	declarations: readonly ParamDeclaration[],
): string[] {
	const marked = new Set(preset.secretParams);
	return Object.keys(preset.values)
		.filter((name) => {
			const decl = declarations.find((d) => d.name === name);
			return marked.has(name) || decl === undefined || decl.secret === true;
		})
		.sort();
}

/** 搬一个预设，返回搬了几个值；已经被搬过（`secret_refs` 不为空）或者不在了时什么也不做，返回 undefined。 */
async function moveOne(
	tx: Tx,
	presetId: string,
	secrets: Pick<ProjectSecrets, "adopt">,
): Promise<number | undefined> {
	const [preset] = await tx
		.select()
		.from(runPresets)
		.where(and(eq(runPresets.id, presetId), isNull(runPresets.secretRefs)))
		.for("update");
	if (!preset) return undefined;
	const [scenario] = await tx
		.select()
		.from(orchestrations)
		.where(eq(orchestrations.id, preset.orchestrationId));
	if (!scenario) throw new Error(`运行预设 ${preset.id} 的场景 ${preset.orchestrationId} 不存在`);
	const project: ProjectId = scenario.projectId;
	const moving = namesToMove(preset, await headDeclarations(tx, scenario));
	const taken = new Set(
		(
			await tx
				.select({ name: projectSecrets.name })
				.from(projectSecrets)
				.where(eq(projectSecrets.projectId, project))
		).map((row) => row.name),
	);
	// 参数名可以是 `__proto__` 这类名字：按条目收集、一次建出对象，不往普通对象上按名字赋值（那样改的是原型，不产生自有属性）。
	const original = new Map(Object.entries(preset.values));
	const moved: [string, string][] = [];
	for (const param of moving) {
		const name = movedSecretName(scenario.name, preset.name, param, taken);
		taken.add(name);
		await secrets.adopt(tx, project, name, original.get(param), {
			name: preset.updatedBy,
			userId: preset.updatedByUserId,
		});
		moved.push([param, name]);
	}
	const refs = Object.fromEntries(moved);
	const values = Object.fromEntries([...original].filter(([param]) => !moving.includes(param)));
	await tx
		.update(runPresets)
		.set({ values, secretRefs: refs, secretParams: [] })
		.where(eq(runPresets.id, preset.id));
	return moving.length;
}

/**
 * 搬完所有还没搬的预设。返回这一次提交了几个预设（每个一个事务）、其中搬了几个值（给启动日志用；只有数量，没有值）。
 */
export async function movePresetSecrets(
	db: Db,
	secrets: Pick<ProjectSecrets, "adopt">,
): Promise<{ presets: number; values: number }> {
	const pending = await db
		.select({ id: runPresets.id })
		.from(runPresets)
		.where(isNull(runPresets.secretRefs));
	let presets = 0;
	let values = 0;
	for (const { id } of pending) {
		const moved = await db.transaction((tx) => moveOne(tx, id, secrets));
		if (moved === undefined) continue;
		presets += 1;
		values += moved;
	}
	return { presets, values };
}
