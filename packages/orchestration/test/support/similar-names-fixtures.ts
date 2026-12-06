// 结构检查的夹具：正例全绿；反例至少命中期望的规则；改名的反例命中名字表。
import type { Rule } from "./similar-names-check.js";

export interface Fixture {
	id: string;
	patch: (text: string) => string;
	/** 期望命中的规则，全部都要出现。 */
	expect: Rule[];
	/** 期望某条发现的文字里含有它。 */
	message?: string;
}

/** 把文本里第一处 `from` 换成 `to`；找不到锚点就报错。 */
const rep = (from: string, to: string) => (text: string) => {
	if (!text.includes(from)) throw new Error(`找不到锚点：${from.slice(0, 50)}`);
	return text.replace(from, to);
};
/** 把文本里的一个名字全部换掉。 */
const rename = (from: string, to: string) => (text: string) => {
	if (!text.includes(from)) throw new Error(`找不到名字：${from}`);
	return text.split(from).join(to);
};

const LAST = "\treturn out;\n}\n";

export const POSITIVES: { id: string; patch: (text: string) => string }[] = [
	{ id: "P1", patch: (text) => text },
	{
		id: "P2",
		patch: rep("export interface AgentDev", "// 注释\n\n\nexport interface AgentDev"),
	},
];

export const NEGATIVES: Fixture[] = [
	{
		id: "S-Q1",
		patch: rep(
			"export const MAX_LISTED = 30;",
			"export const MAX_LISTED = 30;\nexport const CACHE = 5;",
		),
		expect: ["Q1"],
	},
	{
		id: "S-Q2",
		patch: rep(
			"return spend(prep, PREP, length);",
			"return Math.max(1, 0) > 0 && spend(prep, PREP, length);",
		),
		expect: ["Q2", "Q6"],
	},
	{
		id: "S-Q3",
		patch: rep(
			"\t\tif (!step(prep)) return out;\n\t\tconst name = published[i] as string;",
			"\t\tconst name = published[i] as string;\n\t\tif (!step(prep)) return out;",
		),
		expect: ["Q3"],
	},
	{
		id: "S-Q4",
		patch: rep(
			"export function sourceOf<T>(items: readonly T[], name: (item: T) => string): Source {",
			"function peek(x: readonly unknown[]): number {\n\treturn x.length;\n}\nexport function sourceOf<T>(items: readonly T[], name: (item: T) => string): Source {\n\tpeek(items);",
		),
		expect: ["Q1", "Q2", "Q4"],
	},
	{
		id: "S-Q5",
		patch: rep(
			"\tconst out: string[] = [];\n\tfor (let i = 0; i < published.length",
			"\tconst out: string[] = [...[]];\n\tfor (let i = 0; i < published.length",
		),
		expect: ["Q5"],
	},
	{
		id: "S-Q4b",
		patch: rep(
			"\tconst seen = new Set<string>();",
			"\tconst seen = new Set<string>();\n\tconst keep = published;\n\tvoid keep;",
		),
		expect: ["Q4"],
	},
	{
		id: "N01",
		patch: rep(
			"return { count: items.length, at: (index) => name(items[index] as T) };",
			"const all = items.map(name);\n\treturn { count: all.length, at: (index) => all[index] as string };",
		),
		expect: ["Q2", "Q4"],
	},
	{
		id: "N02",
		patch: rep(
			"\t\tfor (let i = 0; i < agent.dev.length; i++) {",
			"\t\tconst devAll = agent.dev.map((d) => d);\n\t\tfor (let i = 0; i < devAll.length; i++) {",
		),
		expect: ["Q2", "Q3", "Q4"],
	},
	{ id: "N03", patch: rep(LAST, "\treturn out.sort();\n}\n"), expect: ["Q2"] },
	{
		id: "N04",
		patch: rep(
			"\tfor (let i = 0; i < published.length; i++) {\n\t\tif (!step(prep)) return out;\n\t\tconst name = published[i] as string;",
			"\tfor (const name of published) {\n\t\tif (!step(prep)) return out;",
		),
		expect: ["Q5"],
	},
	{
		id: "N05",
		patch: rep(
			"\tfor (let a = 0; a < agents.length; a++) {",
			"\tagents.forEach((x) => x);\n\tfor (let a = 0; a < agents.length; a++) {",
		),
		expect: ["Q2", "Q4"],
	},
	{
		id: "N06",
		patch: rep(
			"\tfor (let i = 0; i < published.length; i++) {",
			"\tfor (let i = 0; i < published.slice(0).length; i++) {",
		),
		expect: ["Q2", "Q3", "Q4"],
	},
	{
		id: "N07",
		patch: rep(
			"\t\tfor (let i = 0; i < agent.dev.length; i++) {\n\t\t\tif (!step(prep)) return out;",
			"\t\tlet i = 0;\n\t\twhile (i < agent.dev.length) {\n\t\t\tif (!step(prep)) return out;\n\t\t\ti++;",
		),
		expect: ["Q5"],
	},
	{
		id: "N08",
		patch: rep("Math.min(items.length, MAX_LISTED)", "items.length"),
		expect: ["Q3"],
	},
	{
		id: "N09",
		patch: rep(
			"const agent = agents[a] as AgentDev;",
			"const { online } = agents[a] as AgentDev;\n\t\tconst agent = agents[a] as AgentDev;\n\t\tvoid online;",
		),
		expect: ["Q5"],
	},
	{
		id: "N10",
		patch: rep(
			"\t\tif (!agent.online) continue;",
			"\t\tObject.keys(agent);\n\t\tif (!agent.online) continue;",
		),
		expect: ["Q2"],
	},
	{
		id: "N11",
		patch: rep(
			"\tfor (let i = 0; i < published.length; i++) {",
			"\tconst copy = Array.from(published);\n\tfor (let i = 0; i < published.length; i++) {\n\t\tvoid copy;",
		),
		expect: ["Q2"],
	},
	{
		id: "N12",
		patch: rep(
			"export function listedNames",
			"function widen(x: readonly string[]): readonly string[] {\n\treturn x;\n}\nexport function listedNames",
		),
		expect: ["Q1"],
	},
	{
		id: "N13",
		patch: (text) => `import { sep } from "node:path";\n${text}`,
		expect: ["Q1"],
	},
	{
		id: "N14",
		patch: rep(
			"\tconst out: string[] = [];\n\tfor (let i = 0; i < published.length",
			"\tconst out: string[] = [].concat([]);\n\tfor (let i = 0; i < published.length",
		),
		expect: ["Q2"],
	},
	{
		id: "S-Q2b",
		patch: rep(
			"\tconst seen = new Set<string>();",
			"\tprep = newMeter(WORK_LIMIT);\n\tconst seen = new Set<string>();",
		),
		expect: ["Q2"],
	},
	{
		id: "S-Q6a",
		patch: rep(
			"return spend(prep, PREP, length);",
			"return spend(newMeter(WORK_LIMIT), PREP, length);",
		),
		expect: ["Q2", "Q6"],
	},
	{
		id: "S-Q6b",
		patch: rep(
			"return { versions, names: collectPackageNames(published, agents, work), work };",
			"return { versions, names: collectPackageNames(published, agents, newMeter(limit)), work };",
		),
		expect: ["Q6"],
	},
	{
		id: "S-Q6c",
		patch: rep(
			"return { versions, names: collectPackageNames(published, agents, work), work };",
			"return { versions, names: collectPackageNames(published, agents, work), work: newMeter(limit) };",
		),
		expect: ["Q6"],
	},
	{
		id: "S-Q6d",
		patch: rep(
			"if (!spend(prep, PREP, 1)) return false;",
			"if (!spend(newMeter(WORK_LIMIT), PREP, 1)) return false;",
		),
		expect: ["Q2", "Q6"],
	},
	// 列名字
	{
		id: "L1",
		patch: rep(
			"\t\tif (!spend(work, LIST, CANDIDATE_COST)) break;\n\t\tconst shown = text(items[i] as T);",
			"\t\tconst shown = text(items[i] as T);\n\t\tif (!spend(work, LIST, CANDIDATE_COST)) break;",
		),
		expect: ["Q3", "Q6"],
	},
	{
		id: "L2",
		patch: rep("\tif (work.out) return { texts, whole: 0 };\n", ""),
		expect: ["Q6"],
	},
	{
		id: "L3",
		patch: rep("\t\tif (!spend(work, LIST, shown.length)) break;\n", ""),
		expect: ["Q6"],
	},
	{
		id: "L4",
		patch: rep(
			"\tconst count = Math.min(items.length, MAX_LISTED);",
			"\tconst count = Math.min(items.slice(0, MAX_LISTED).length, MAX_LISTED);",
		),
		expect: ["Q2", "Q3", "Q4", "Q6"],
	},
	{
		id: "L5",
		patch: rep("\t\tif (shown.length > room) {", "\t\tif (false) {"),
		expect: ["Q6"],
	},
	{
		id: "L6",
		patch: rep(
			"\tconst texts: string[] = [];\n\tif (work.out)",
			"\twork = newMeter(WORK_LIMIT);\n\tconst texts: string[] = [];\n\tif (work.out)",
		),
		expect: ["Q2", "Q6"],
	},
	{
		id: "L7",
		patch: rep("const count = Math.min(items.length, MAX_LISTED);", "const count = items.length;"),
		expect: ["Q3", "Q6"],
	},
	{
		id: "L8",
		patch: rep(
			'texts.push(shown.slice(0, room - 1) + "…");',
			"texts.push(`${shown.slice(0, room - 1)}…`);",
		),
		expect: ["Q5", "Q6"],
	},
	// 取版本
	{
		id: "T1",
		patch: rep("const count = Math.min(rows.length, MAX_VERSIONS);", "const count = rows.length;"),
		expect: ["Q3", "Q6"],
	},
	{
		id: "T2",
		patch: rep(
			"\t\tif (!charge(work, 1)) return out;\n\t\tconst version = rows[i] as string;",
			"\t\tconst version = rows[i] as string;\n\t\tif (!charge(work, 1)) return out;",
		),
		expect: ["Q3", "Q6"],
	},
	{
		id: "T3",
		patch: rep("\t\tif (!charge(work, version.length)) return out;\n", ""),
		expect: ["Q6"],
	},
	{
		id: "T4",
		patch: rep(
			"\tconst out: string[] = [];\n\tconst count = Math.min(rows.length, MAX_VERSIONS);",
			"\tconst out: string[] = [];\n\tconst all = rows.map((r) => r);\n\tconst count = Math.min(all.length, MAX_VERSIONS);",
		),
		expect: ["Q2", "Q4", "Q6"],
	},
	{
		id: "T5",
		patch: rep(
			"\t\tif (version.length <= VERSION_MAX_CHARS) out.push(version);",
			"\t\tout.push(version);",
		),
		expect: ["Q6"],
	},
	{
		id: "T6",
		patch: rep(
			"\tfor (let i = 0; i < count; i++) {\n\t\tif (!charge(work, 1)) return out;\n\t\tconst version = rows[i] as string;",
			"\tfor (const version of rows) {\n\t\tif (!charge(work, 1)) return out;",
		),
		expect: ["Q5", "Q6"],
	},
	// 入口
	{
		id: "E1",
		patch: rep(
			"\tfor (let v = 0; v < versionRows.length; v++) {\n\t\tversions[v] = takeVersions(versionRows[v] as readonly string[], work).sort(newer);\n\t}",
			"\tconst flat = versionRows.flat();\n\tversions[0] = takeVersions(flat, work).sort(newer);",
		),
		expect: ["Q2", "Q4", "Q6"],
	},
	{
		id: "E2",
		patch: rep(
			"takeVersions(versionRows[v] as readonly string[], work)",
			"takeVersions(versionRows[v] as readonly string[], newMeter(limit))",
		),
		expect: ["Q6"],
	},
	{ id: "E3", patch: rep(".sort(newer)", ""), expect: ["Q6", "Q3"] },
	{
		id: "E4",
		patch: rep(
			"\tfor (let v = 0; v < versionRows.length; v++) {",
			"\tversions[0] = (versionRows as string[][]).flat().sort(newer);\n\tfor (let v = 0; v < versionRows.length; v++) {",
		),
		expect: ["Q2", "Q4", "Q6"],
	},
	{
		id: "E5",
		patch: rep(
			"export const VERSION_FETCH_CHARS = 129;",
			"export const VERSION_FETCH_CHARS = 129;\nexport const CACHE = 3;",
		),
		expect: ["Q1"],
	},
	// 改名：检查依赖的名字找不到时，提示去改名字表
	{
		id: "R1",
		patch: rename("collectPackageNames", "gatherPackageNames"),
		expect: ["N0"],
		message: "检查找不到预期的名字 collectPackageNames：若是改了名，请同步改",
	},
	{
		id: "R2",
		patch: rename("published", "listing"),
		expect: ["N0"],
		message: "检查找不到预期的名字 published",
	},
	{
		id: "R3",
		patch: rename("const agent =", "const entry ="),
		expect: ["N0"],
		message: "检查找不到预期的名字 agent",
	},
	{
		id: "R4",
		patch: rename("MAX_LISTED_CHARS", "LISTED_CHARS_MAX"),
		expect: ["N0"],
		message: "检查找不到预期的名字 MAX_LISTED_CHARS",
	},
];
