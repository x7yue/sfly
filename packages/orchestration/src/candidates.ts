// biome-ignore-all lint/style/useTemplate: 文字写法固定
import {
	CANDIDATE_COST,
	LIST,
	MAX_CANDIDATES,
	type Meter,
	newMeter,
	PREP,
	type Source,
	spend,
	WORK_LIMIT,
} from "./similar-ids.js";

/** 报错里列出的名字个数。 */
export const MAX_LISTED = 30;
/** 报错里列出的名字合起来（含分隔符）的字符数。 */
export const MAX_LISTED_CHARS = 2048;
/** 一个包最多列出的已发布版本个数。 */
export const MAX_VERSIONS = 200;
/** 版本号的最大长度。 */
export const VERSION_MAX_CHARS = 128;
/** 版本号读取的字符数。 */
export const VERSION_FETCH_CHARS = 129;

/** 取一个名字之前的检查。 */
function step(prep: Meter): boolean {
	if (prep.taken >= MAX_CANDIDATES) {
		prep.out = true;
		return false;
	}
	if (!spend(prep, PREP, 1)) return false;
	prep.taken++;
	return true;
}

/** 读到名字之后的检查。 */
function charge(prep: Meter, length: number): boolean {
	return spend(prep, PREP, length);
}

/** 名字序列。 */
export function sourceOf<T>(items: readonly T[], name: (item: T) => string): Source {
	return { count: items.length, at: (index) => name(items[index] as T) };
}

/** 报错里列出的名字。 */
export interface Listed {
	texts: string[];
	whole: number;
}

/** 报错里列出的名字，长度受控。 */
export function listedNames<T>(
	items: readonly T[],
	text: (item: T) => string,
	work: Meter,
): Listed {
	const texts: string[] = [];
	if (work.out) return { texts, whole: 0 };
	let used = 0;
	const count = Math.min(items.length, MAX_LISTED);
	for (let i = 0; i < count; i++) {
		if (!spend(work, LIST, CANDIDATE_COST)) break;
		const shown = text(items[i] as T);
		if (!spend(work, LIST, shown.length)) break;
		const room = MAX_LISTED_CHARS - used - (i > 0 ? 1 : 0);
		if (shown.length > room) {
			if (room > 1) texts.push(shown.slice(0, room - 1) + "…");
			return { texts, whole: i };
		}
		texts.push(shown);
		used += shown.length + (i > 0 ? 1 : 0);
	}
	return { texts, whole: texts.length };
}

/** 列出某个包可供选择的版本。 */
export function takeVersions(rows: readonly string[], work: Meter): string[] {
	const out: string[] = [];
	const count = Math.min(rows.length, MAX_VERSIONS);
	for (let i = 0; i < count; i++) {
		if (!charge(work, 1)) return out;
		const version = rows[i] as string;
		if (!charge(work, version.length)) return out;
		if (version.length <= VERSION_MAX_CHARS) out.push(version);
	}
	return out;
}

export interface AgentDev {
	online: boolean;
	dev: readonly { name: string }[];
}

/** 包名来源：已发布的包名，加在线 Agent 加载着的开发包。 */
export function collectPackageNames(
	published: readonly string[],
	agents: readonly AgentDev[],
	prep: Meter,
): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (let i = 0; i < published.length; i++) {
		if (!step(prep)) return out;
		const name = published[i] as string;
		if (!charge(prep, name.length)) return out;
		if (!seen.has(name)) {
			seen.add(name);
			out.push(name);
		}
	}
	for (let a = 0; a < agents.length; a++) {
		if (!step(prep)) return out;
		const agent = agents[a] as AgentDev;
		if (!agent.online) continue;
		for (let i = 0; i < agent.dev.length; i++) {
			if (!step(prep)) return out;
			const name = (agent.dev[i] as { name: string }).name;
			if (!charge(prep, name.length)) return out;
			if (!seen.has(name)) {
				seen.add(name);
				out.push(name);
			}
		}
	}
	return out;
}

/** 一次编辑请求用到的版本和包名。 */
export interface Prepared {
	versions: string[][];
	names: string[];
	work: Meter;
}

/** 准备编辑请求用到的版本和包名。 */
export function prepareNames(
	versionRows: readonly (readonly string[])[],
	published: readonly string[],
	agents: readonly AgentDev[],
	newer: (a: string, b: string) => number,
	limit: number = WORK_LIMIT,
): Prepared {
	const work = newMeter(limit);
	const versions: string[][] = [];
	for (let v = 0; v < versionRows.length; v++) {
		versions[v] = takeVersions(versionRows[v] as readonly string[], work).sort(newer);
	}
	return { versions, names: collectPackageNames(published, agents, work), work };
}
