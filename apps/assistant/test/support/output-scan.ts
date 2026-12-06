// 输出检查：把 secret 值切成固定长度的片段，在各个输出目标的全文里逐个查找。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** 片段长度：不短于它的连续片段至少含一个片段，必被找到；更短的不在检查范围内。 */
export const WINDOW = 6;

/** 每个值每个起点的片段，去重。 */
export function windowsOf(values: readonly string[], size = WINDOW): string[] {
	const set = new Set<string>();
	for (const value of values) {
		for (let i = 0; i + size <= value.length; i++) set.add(value.slice(i, i + size));
	}
	return [...set];
}

export interface Scan {
	/** 命中的片段（去重）。 */
	hits: string[];
	/** 命中的完整值。 */
	full: string[];
}

/** 在一段文本里找片段和完整值。 */
export function scanOutputs(
	text: string,
	values: readonly string[],
	windows: readonly string[] = windowsOf(values),
): Scan {
	return {
		hits: windows.filter((w) => text.includes(w)),
		full: values.filter((v) => v.length > 0 && text.includes(v)),
	};
}

/** 片段集不得出现在固定文案里（固定文案撞上时在这里失败，不让别的用例莫名失败）。 */
export function assertWindowsDistinct(
	windows: readonly string[],
	fixedTexts: readonly string[],
): void {
	const clash = windows.filter((w) => fixedTexts.some((text) => text.includes(w)));
	if (clash.length > 0)
		throw new Error(`D1：${clash.length} 个（例 ${clash.slice(0, 3).join("、")}）`);
}

export interface LeakInputs {
	h: {
		dataDir: string;
		logs: string[];
		events: { of(id: string): unknown };
		sessions: { shutdown(): Promise<void> };
	};
	/** 会话 ID。 */
	id: string;
	/** secret 值。 */
	values: readonly string[];
	/** 每个 `turn_end` 事件的原文。 */
	turnEnds?: readonly string[];
	/** 模型收到的请求体。 */
	bodies?: readonly string[];
	/** 本用例注入的异常原文（原样子串），只作附带信息。 */
	rawErrors?: readonly string[];
}

interface TargetReport {
	name: string;
	scan: Scan;
	/** 出现在这个目标里的 `rawErrors`。 */
	raw: string[];
	text: string;
}

export interface LeakReport {
	targets: TargetReport[];
	clean: boolean;
}

const readText = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

/** 目录下全部文件的相对路径。 */
function filesUnder(dir: string, base = ""): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? filesUnder(path, `${base}${name}/`) : [`${base}${name}`];
	});
}

/** 先让 pi 全部退出，再读全部目标的全文，逐个目标查找。 */
export async function leakReport(inputs: LeakInputs): Promise<LeakReport> {
	await inputs.h.sessions.shutdown();
	const dir = join(inputs.h.dataDir, "sessions", inputs.id);
	const windows = windowsOf(inputs.values);
	const texts: Array<[string, string]> = [
		["log", inputs.h.logs.join("\n")],
		["events", JSON.stringify(inputs.h.events.of(inputs.id))],
		["turn-end", (inputs.turnEnds ?? []).join("\n")],
		["bodies", (inputs.bodies ?? []).join("\n")],
		...filesUnder(dir).map((file): [string, string] => [`file:${file}`, readText(join(dir, file))]),
	];
	const targets = texts.map(([name, text]) => ({
		name,
		text,
		scan: scanOutputs(text, inputs.values, windows),
		raw: (inputs.rawErrors ?? []).filter((r) => text.includes(r)),
	}));
	const clean = targets.every((t) => t.scan.hits.length === 0 && t.scan.full.length === 0);
	return { targets, clean };
}

const hasHit = (t: TargetReport) => t.scan.hits.length > 0 || t.scan.full.length > 0;

function describeScan(scan: Scan): string {
	if (scan.hits.length === 0 && scan.full.length === 0) return "无";
	const examples = scan.hits.length > 0 ? `（例 ${scan.hits.slice(0, 3).join("、")}）` : "";
	return `片段 ${scan.hits.length} 个${examples}，完整值 ${scan.full.length} 个`;
}

/** 任何目标有片段或完整值命中就抛。 */
export function assertNoLeak(report: LeakReport): void {
	const bad = report.targets.filter(hasHit).map((t) => `${t.name}: ${describeScan(t.scan)}`);
	if (bad.length > 0) throw new Error(`O1：${bad.join("; ")}`);
}

/** 逐个目标一行：命中情况，和出现过的 `rawErrors`。 */
export function describeReport(report: LeakReport): string {
	return report.targets
		.map(
			(t) =>
				`${t.name}: ${describeScan(t.scan)}${t.raw.length > 0 ? `；附带：${t.raw.join("、")}` : ""}`,
		)
		.join("\n");
}
