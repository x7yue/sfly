// 待批准的操作的请求摘要（#496）：存操作时按接口算好几行「这个请求要做什么」，批准人据此分开两条同一类的操作。
// 请求体加密存放、不返回；摘要只写结构（改了哪些节点的哪些字段、预设的名称和参数名），一律不写参数、输入、设置的值：
// 值里可能有 secret（请求体还没经过业务层的检查），字段名、节点 ID、名称不是值。
import { type DiffableDocument, type DocumentDiff, diffDocuments } from "@sfly/orchestration";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/database.js";
import { orchestrations, orchestrationVersions, runPresets, runs } from "../db/schema.js";

/** 摘要最多几行：改动很多时后面合成一行「还有 N 处」。 */
export const SUMMARY_MAX_LINES = 20;

/** 要算摘要的请求：接口的路径模板（`方法 路径`）、路径参数、请求体（已经过契约校验，这里仍按不可信的数据读）。 */
export interface SummaryRequest {
	route: string;
	params: Record<string, string>;
	body: unknown;
}

/** 算这个请求的摘要；算不出（接口不认识、读库出错）时为空，不挡住提交。 */
export async function summarize(db: Db, request: SummaryRequest): Promise<string[]> {
	try {
		return cap(await lines(db, request));
	} catch {
		return [];
	}
}

async function lines(db: Db, { route, params, body }: SummaryRequest): Promise<string[]> {
	const id = params.id ?? "";
	switch (route) {
		case "POST /orchestrations/:id/versions": {
			const scenario = await scenarioHead(db, id);
			const document = field(body, "document");
			if (scenario === undefined || !isDocument(document)) return [];
			return [
				`保存场景「${scenario.name}」的新版本（${basedOn(body, scenario.head)}）`,
				...diffLines(scenario.document, document),
			];
		}
		case "POST /orchestrations/:id/edits": {
			const scenario = await scenarioHead(db, id);
			const operations = field(body, "operations");
			if (scenario === undefined || !Array.isArray(operations)) return [];
			return [
				`局部编辑场景「${scenario.name}」（${basedOn(body, scenario.head)}）`,
				...operations.map(editLine),
			];
		}
		case "POST /orchestrations/:id/versions/:number/restore": {
			const scenario = await scenarioHead(db, id);
			const number = Number(params.number);
			if (scenario === undefined || !Number.isInteger(number)) return [];
			const [version] = await db
				.select({ document: orchestrationVersions.document })
				.from(orchestrationVersions)
				.where(
					and(
						eq(orchestrationVersions.orchestrationId, id),
						eq(orchestrationVersions.number, number),
					),
				);
			return [
				`把场景「${scenario.name}」恢复到第 ${number} 版（现在是第 ${scenario.head} 版）`,
				...(version ? diffLines(scenario.document, version.document) : []),
			];
		}
		case "PATCH /orchestrations/:id": {
			const scenario = await scenarioHead(db, id);
			if (scenario === undefined) return [];
			const changed = presentKeys(body).map((key) => SCENARIO_SETTINGS[key] ?? key);
			return [`改场景「${scenario.name}」的设置：${changed.join("、")}`];
		}
		case "POST /orchestrations/:id/unarchive": {
			const scenario = await scenarioHead(db, id);
			return scenario === undefined ? [] : [`取消归档场景「${scenario.name}」`];
		}
		case "POST /orchestrations/:id/presets": {
			const scenario = await scenarioHead(db, id);
			if (scenario === undefined) return [];
			return [
				`在场景「${scenario.name}」新建运行预设「${text(field(body, "name"))}」`,
				...presetParamLines(field(body, "params")),
			];
		}
		case "PATCH /orchestrations/:id/presets/:presetId": {
			const [preset] = await db
				.select({ name: runPresets.name, scenario: orchestrations.name })
				.from(runPresets)
				.innerJoin(orchestrations, eq(orchestrations.id, runPresets.orchestrationId))
				.where(and(eq(runPresets.id, params.presetId ?? ""), eq(runPresets.orchestrationId, id)));
			if (preset === undefined) return [];
			const changed = presentKeys(body).map((key) => PRESET_FIELDS[key] ?? key);
			return [
				`改场景「${preset.scenario}」的运行预设「${preset.name}」：${changed.join("、")}`,
				...presetParamLines(field(body, "params")),
			];
		}
		case "POST /orchestrations/:id/presets/:presetId/copy": {
			const [preset] = await db
				.select({ name: runPresets.name, scenario: orchestrations.name })
				.from(runPresets)
				.innerJoin(orchestrations, eq(orchestrations.id, runPresets.orchestrationId))
				.where(and(eq(runPresets.id, params.presetId ?? ""), eq(runPresets.orchestrationId, id)));
			if (preset === undefined) return [];
			return [
				`复制场景「${preset.scenario}」的运行预设「${preset.name}」，新名称「${text(field(body, "name"))}」`,
			];
		}
		case "POST /runs/:id/cancel": {
			const [run] = await db
				.select({ scenario: orchestrations.name, version: orchestrationVersions.number })
				.from(runs)
				.innerJoin(orchestrations, eq(orchestrations.id, runs.orchestrationId))
				.innerJoin(orchestrationVersions, eq(orchestrationVersions.id, runs.orchestrationVersionId))
				.where(eq(runs.id, id));
			return run === undefined ? [] : [`取消场景「${run.scenario}」第 ${run.version} 版的一次运行`];
		}
		case "POST /orchestrations/:id/runs": {
			const scenario = await scenarioHead(db, id);
			if (scenario === undefined) return [];
			const given = [
				...presentKeys(field(body, "params")),
				...presentKeys(field(body, "secret_refs")),
			];
			const preset = field(body, "preset");
			return [
				`触发场景「${scenario.name}」的最新版本（第 ${scenario.head} 版）`,
				...(typeof preset === "string" ? [`用运行预设 ${preset}`] : []),
				...(given.length > 0 ? [`给了参数：${[...new Set(given)].join("、")}`] : []),
			];
		}
		default:
			return [];
	}
}

const SCENARIO_SETTINGS: Record<string, string> = {
	name: "名称",
	description: "说明",
	run_notification: "运行通知",
	focus_items: "关注项",
};

const PRESET_FIELDS: Record<string, string> = {
	name: "名称",
	description: "说明",
	params: "预设参数",
};

async function scenarioHead(
	db: Db,
	id: string,
): Promise<{ name: string; head: number; document: DiffableDocument } | undefined> {
	const [row] = await db
		.select({
			name: orchestrations.name,
			head: orchestrations.headVersion,
			document: orchestrationVersions.document,
		})
		.from(orchestrations)
		.leftJoin(
			orchestrationVersions,
			and(
				eq(orchestrationVersions.orchestrationId, orchestrations.id),
				eq(orchestrationVersions.number, orchestrations.headVersion),
			),
		)
		.where(eq(orchestrations.id, id));
	if (row === undefined) return undefined;
	return { name: row.name, head: row.head, document: row.document ?? { nodes: [] } };
}

/** 两份文档的差异写成几行：只写哪里变了（节点、字段的路径、连线），不写前后的值。 */
export function diffLines(before: DiffableDocument, after: DiffableDocument): string[] {
	const diff: DocumentDiff = diffDocuments(before, after);
	const out: string[] = [];
	if (diff.settings.length > 0) {
		out.push(`改场景的设置：${diff.settings.map((c) => c.path).join("、")}`);
	}
	for (const node of diff.nodes.added) out.push(`新增节点 ${nodeName(node)}`);
	for (const node of diff.nodes.removed) out.push(`删除节点 ${nodeName(node)}`);
	for (const node of diff.nodes.changed) {
		out.push(`改节点 ${nodeName(node)}：${node.changes.map((c) => c.path).join("、")}`);
	}
	for (const edge of diff.edges.added) out.push(`新增连线 ${edge.from} → ${edge.to}`);
	for (const edge of diff.edges.removed) out.push(`删除连线 ${edge.from} → ${edge.to}`);
	// 新文档里没写位置的节点不算移动：保存时按布局补上，不是这次要改的。
	const placed = new Set(
		after.nodes.filter((n) => field(n, "position") !== undefined).map((n) => n.id),
	);
	const moved = diff.moved.filter((id) => placed.has(id));
	if (moved.length > 0) out.push(`移动了 ${moved.length} 个节点的位置`);
	const notes = diff.annotations;
	const noteCount = notes.added.length + notes.removed.length + notes.changed.length;
	if (noteCount > 0) out.push(`改了 ${noteCount} 个注释框`);
	if (out.length === 0) out.push("和现在的版本没有差别");
	return out;
}

/**
 * 请求的编辑起点：写请求体里的 `base_version`（请求要基于哪一版）；和场景现在的最新版本不同时一并写出（批准时会因为版本冲突做不成）。
 * 差异总是对着现在的最新版本算。
 */
function basedOn(body: unknown, head: number): string {
	const base = field(body, "base_version");
	if (typeof base !== "number" || !Number.isInteger(base)) return `现在是第 ${head} 版`;
	return base === head ? `基于第 ${base} 版` : `基于第 ${base} 版，现在是第 ${head} 版`;
}

function nodeName(node: { id: string; display_name?: string }): string {
	return node.display_name === undefined ? node.id : `${node.id}（${node.display_name}）`;
}

/** 局部编辑的一个操作写成一行：改哪个节点的哪个字段、加删哪个节点和连线；不写值（输入、Agent 名都不写）。 */
function editLine(operation: unknown): string {
	const op = field(operation, "op");
	switch (op) {
		case "add_node": {
			const node = `${text(field(operation, "package"))}:${text(field(operation, "node"))}`;
			const id = field(operation, "id");
			const after = field(operation, "after");
			return `新增节点${typeof id === "string" ? ` ${id}` : ""}（${node}）${
				typeof after === "string" ? `，接在 ${after} 后面` : ""
			}`;
		}
		case "remove_node":
			return `删除节点 ${text(field(operation, "node"))}`;
		case "connect":
			return `新增连线 ${text(field(operation, "from"))} → ${text(field(operation, "to"))}`;
		case "disconnect":
			return `删除连线 ${text(field(operation, "from"))} → ${text(field(operation, "to"))}`;
		case "set":
			return `改节点 ${text(field(operation, "node"))}：${text(field(operation, "field"))}`;
		default:
			return "一个不认识的编辑操作";
	}
}

/** 预设参数的清单写成一行：只写参数名，引用密钥的标出来（密钥名不是值），值不写。 */
function presetParamLines(params: unknown): string[] {
	if (!Array.isArray(params)) return [];
	const names = params.map((param) => {
		const name = text(field(param, "name"));
		return field(param, "secret_ref") === undefined ? name : `${name}（引用密钥）`;
	});
	return [`预设参数：${names.length > 0 ? names.join("、") : "（无）"}`];
}

function cap(all: string[]): string[] {
	if (all.length <= SUMMARY_MAX_LINES) return all;
	const kept = all.slice(0, SUMMARY_MAX_LINES - 1);
	return [...kept, `还有 ${all.length - kept.length} 处`];
}

function field(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)[key]
		: undefined;
}

/** 请求体里给了的键（值不是 undefined 的）。 */
function presentKeys(value: unknown): string[] {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
	return Object.entries(value)
		.filter(([, v]) => v !== undefined)
		.map(([k]) => k);
}

/** 名称、ID 这类字段：是字符串就照写，不是就写成「？」（不把对象、数组这类可能装着值的东西转成文字）。 */
function text(value: unknown): string {
	return typeof value === "string" ? value : "？";
}

function isDocument(value: unknown): value is DiffableDocument {
	return Array.isArray(field(value, "nodes"));
}
