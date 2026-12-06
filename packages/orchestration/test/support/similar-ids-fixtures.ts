// 相似度文件结构检查的夹具：改动写成「锚点 → 替换」，每个夹具列出必须命中的规则。

export interface Edit {
	anchor: string;
	to: string;
}
export interface Negative {
	id: string;
	edits: readonly Edit[];
	/** 命中其中任一条即算符合。 */
	expect: readonly string[];
}
export interface Positive {
	id: string;
	text: string;
}
export interface Renamed {
	id: string;
	/** 改名后检查要点出的名字。 */
	name: string;
	from: string;
	to: string;
}

/** 锚点必须恰好出现一次。 */
export function applyEdits(text: string, edits: readonly Edit[]): string {
	let out = text;
	for (const { anchor, to } of edits) {
		const first = out.indexOf(anchor);
		if (first < 0 || out.indexOf(anchor, first + 1) >= 0) {
			throw new Error(`锚点不是恰好出现一次：${anchor.slice(0, 50)}`);
		}
		out = out.slice(0, first) + to + out.slice(first + anchor.length);
	}
	return out;
}

const rep = (anchor: string, to: string): Edit => ({ anchor, to });
const before = (anchor: string, code: string): Edit => rep(anchor, `${code}\n${anchor}`);
const OUTER = "\tconst out: string[] = [];";
const INLOOP = "\t\t\tconst gap =";
const ROOF = "export function similarNodeIds";
const RANK_TAIL =
	"\t\t\tif (!spend(m, RANK, 1 + Math.min(id.length, (top.id[TOP - 1] as string).length)))\n\t\t\t\treturn false;\n";
const RANK_INSERT =
	"\t\t\tif (!spend(m, RANK, 1 + Math.min(id.length, (top.id[pos - 1] as string).length)))\n\t\t\t\treturn false;\n";
const N = (id: string, expect: readonly string[], ...edits: Edit[]): Negative => ({
	id,
	edits,
	expect,
});

export const NEGATIVES: readonly Negative[] = [
	// 每条规则至少一个只被它判红的夹具
	N("S-X1", ["X1"], before(ROOF, "const cache = 5;\nvoid cache;")),
	N("S-B1a", ["B1"], before(OUTER, "\ttry {\n\t\tm.left += 0;\n\t} catch (e) {\n\t\tvoid e;\n\t}")),
	N("S-B1b", ["B1"], before(OUTER, "\tconst [first] = m.by;\n\tvoid first;")),
	N("S-W1", ["W1"], before(INLOOP, "\t\t\tconst keep = candidate;\n\t\t\tvoid keep;")),
	N("S-W2", ["W2"], before(OUTER, "\tvoid source.count;")),
	N(
		"S-W3",
		["W3"],
		rep(
			"\tlet size = 0;\n\tfor (let i = 0; i < lowered.length; i++) {",
			"\tlet size = data.length - data.length;\n\tfor (let i = 0; i < lowered.length; i++) {",
		),
	),
	N(
		"S-R1",
		["R1"],
		rep(
			"const gap = wanted.size > other.size ? wanted.size - other.size : other.size - wanted.size;",
			"const gap = Math.abs(wanted.size - other.size);",
		),
	),
	N(
		"S-R2",
		["R2"],
		rep(
			"return c >= 8192 && c <= 8202;",
			"return c >= 8192 && c <= 8202 && isSeparator(0) === false;",
		),
	),
	N("S-C1", ["C1"], before(OUTER, "\tfor (let q = 0; q < 3; q++) {\n\t\tm.left += 0;\n\t}")),
	N("S-C2", ["C2"], before(INLOOP, "\t\t\tif (m.left < 0) continue;")),
	N("S-C3a", ["C3"], rep("\tif (!spend(m, LOWER, text.length)) return null;\n", "")),
	N("S-C3b", ["C3"], rep("\tif (!spend(m, LOWER, lowered.length)) return null;\n", "")),
	N("S-C3c", ["C3"], rep(RANK_TAIL, "")),
	N(
		"S-C3d",
		["C3"],
		rep("if (!spend(m, CELLS, 2 * width)) return OUT;", "if (!spend(m, CELLS, width)) return OUT;"),
	),
	N("S-H1", ["H1"], before(INLOOP, "\t\t\tconst LOOSE = 5;\n\t\t\tvoid LOOSE;")),
	// 现实形态
	N("N01", ["R1", "W1"], before(OUTER, '\tid.split("").forEach((x) => x);')),
	N("N02", ["B1", "R1"], before(OUTER, "\tvoid [...id.matchAll(/a/g)];")),
	N("N03", ["R1", "W1"], before(INLOOP, "\t\t\tif (candidate.indexOf(id) >= 0) break;")),
	N("N04", ["R1", "W1"], before(INLOOP, "\t\t\tif (candidate.includes(id)) break;")),
	N("N05", ["R1"], before(OUTER, "\tout.sort();")),
	N(
		"N06",
		["B1", "W2"],
		before(OUTER, "\tvoid [...(source as unknown as string[])].map((x) => x);"),
	),
	N("N07", ["W1"], before(INLOOP, "\t\t\tvoid candidate[0];")),
	N("N08", ["W1", "W2", "C1"], before(OUTER, "\tfor (const ch of id) {\n\t\tvoid ch;\n\t}")),
	N("N09", ["C1"], before(OUTER, "\tlet q = 0;\n\twhile (q < 3) {\n\t\tq++;\n\t}")),
	N(
		"N10",
		["C1"],
		rep(
			"\t\tif (!spend(m, CELLS, 1)) return OUT;\n\t\tconst lo =",
			"\t\tconst lo0 = 0;\n\t\tvoid lo0;\n\t\tif (!spend(m, CELLS, 1)) return OUT;\n\t\tconst lo =",
		),
	),
	N(
		"N11",
		["R1", "W1"],
		rep(
			"better = id < (top.id[pos - 1] as string);",
			"better = id.localeCompare(top.id[pos - 1] as string) < 0;",
		),
	),
	N("N12", ["B1", "R1"], before(OUTER, '\tvoid new RegExp("a");')),
	N(
		"N13",
		["X1", "R1", "W1"],
		before(ROOF, "function helper(x: string): number {\n\treturn x.length;\n}"),
		before(INLOOP, "\t\t\thelper(candidate);"),
	),
	N("N14", ["B1"], before(INLOOP, "\t\t\tvoid `${candidate}`;")),
	N("N15", ["B1", "R1"], before(INLOOP, "\t\t\tvoid Array.from(candidate);")),
	N("N16", ["R1", "B1"], before(OUTER, '\tout.fill("");')),
	N(
		"N17",
		["R2"],
		rep("\t\tif (k === len) return 1;", "\t\tif (k === len) return containsCodes(long, short, m);"),
	),
	N("N18", ["B1"], before(OUTER, "\ttry {\n\t\tvoid 0;\n\t} catch {\n\t}")),
	N(
		"N19",
		["B1"],
		rep(
			"\t\tconst swap = prev;\n\t\tprev = cur;\n\t\tcur = swap;",
			"\t\t[prev, cur] = [cur, prev];",
		),
	),
	N(
		"N20",
		["H1"],
		rep(
			"\t\tconst x = j - i + k + 1;",
			"\t\tconst spend = 0;\n\t\tvoid spend;\n\t\tconst x = j - i + k + 1;",
		),
	),
	N("N21", ["B1"], before(INLOOP, "\t\t\tvoid (id + candidate);")),
	N(
		"N22",
		["H1"],
		rep(
			"\t\t\tconst gap =",
			"\t\t\t{\n\t\t\t\tconst other = 1;\n\t\t\t\tvoid other;\n\t\t\t}\n\t\t\tconst gap =",
		),
	),
	N(
		"N23",
		["C1", "C2"],
		rep(
			"if (!spend(m, CAND, CANDIDATE_COST)) break;",
			"if (!spend(m, CAND, CANDIDATE_COST)) continue;",
		),
	),
	N(
		"N24",
		["C2"],
		rep("if (r === OUT) break;\n\t\t\t\td = r;", "if (r === OUT) continue;\n\t\t\t\td = r;"),
	),
	N(
		"N25",
		["C2"],
		rep(
			"if (hit && !offer(top, d, candidate, m)) break;",
			"if (hit && !offer(top, d, candidate, m)) continue;",
		),
	),
	N("N26", ["B1", "R1"], before(OUTER, "\tvoid JSON.stringify(id);")),
	N("N27", ["R1", "W1"], before(OUTER, "\tvoid id.slice(1);")),
	N("N28", ["R1"], before(OUTER, "\tvoid Math.random();")),
	N("N29", ["W3", "R1"], before(OUTER, "\tvoid wanted?.data.subarray(0);")),
	N(
		"N30",
		["X1", "B1", "R1"],
		before(ROOF, "const cache = new Map<string, number>();\nvoid cache;"),
	),
	N("N31", ["R1", "W1"], before(INLOOP, "\t\t\tvoid id.concat(candidate);")),
	N("N32", ["W2"], rep("Math.min(source.count, MAX_CANDIDATES)", "source.count")),
	N("N33", ["B1", "R1"], before(OUTER, "\tvoid String(id);")),
	N("N34", ["R1", "W1"], before(INLOOP, "\t\t\tvoid candidate.charCodeAt(0);")),
	N(
		"N35",
		["X1", "R1", "W1"],
		before(ROOF, "function scan(x: string): number {\n\treturn x.charCodeAt(0);\n}"),
	),
	N("N36", ["C3"], rep(RANK_INSERT, "")),
	N(
		"N37",
		["C1"],
		rep(
			"\t\twhile (k > 0) {\n\t\t\tif (!spend(m, KMP, 1)) return OUT;\n\t\t\tif (short.data[i] === short.data[k]) break;",
			"\t\twhile (k > 0) {\n\t\t\tif (short.data[i] === short.data[k]) break;",
		),
	),
	N(
		"N38",
		["C1"],
		rep(
			"\tfor (let x = 0; x < width; x++) {\n\t\tif (!spend(m, CELLS, 1)) return OUT;\n",
			"\tfor (let x = 0; x < width; x++) {\n",
		),
	),
	N(
		"N39",
		["C1"],
		rep(
			"\t\t\tif (!spend(m, CAND, CANDIDATE_COST)) break;\n\t\t\tconst candidate",
			"\t\t\tconst other0 = 0;\n\t\t\tvoid other0;\n\t\t\tif (!spend(m, CAND, CANDIDATE_COST)) break;\n\t\t\tconst candidate",
		),
	),
	N(
		"N40",
		["C1"],
		rep(
			"for (let i = 0; i < TOP; i++) {\n\t\tif (i < top.size)",
			"for (let i = 0; i < top.size; i++) {\n\t\tif (i < top.size)",
		),
	),
	N(
		"N41",
		["W2", "B1"],
		rep(
			"\t\tfor (let i = 0; i < count; i++) {\n\t\t\tif (!spend(m, CAND, CANDIDATE_COST)) break;\n\t\t\tconst candidate = source.at(i);",
			"\t\tfor (const candidate of source as unknown as string[]) {\n\t\t\tif (!spend(m, CAND, CANDIDATE_COST)) break;",
		),
	),
	N(
		"N42",
		["R1", "W1", "W2"],
		rep("const candidate = source.at(i);", "const candidate = source.at(0);"),
	),
	N(
		"N43",
		["C1", "W2"],
		rep(
			"\t\t\tif (!spend(m, CAND, CANDIDATE_COST)) break;\n\t\t\tconst candidate = source.at(i);",
			"\t\t\tconst candidate = source.at(i);\n\t\t\tif (!spend(m, CAND, CANDIDATE_COST)) break;",
		),
	),
];

/** 旧的插入写法：结构检查通过，由计数测试发现问题。 */
const OFFER_BEFORE_FIX = `export function offer(top: Top, d: number, id: string, m: Meter): boolean {
	let pos = top.size < TOP ? top.size : TOP;
	if (top.size === TOP) {
		if (!spend(m, RANK, 1)) return false;
		if (d > (top.d[TOP - 1] as number)) return true;
		if (d === (top.d[TOP - 1] as number)) {
			if (!spend(m, RANK, 1 + Math.min(id.length, (top.id[TOP - 1] as string).length)))
				return false;
			if (!(id < (top.id[TOP - 1] as string))) return true;
		}
		pos = TOP - 1;
	} else {
		top.size++;
	}
	while (pos > 0) {
		if (!spend(m, RANK, 1)) return false;
		const before = top.d[pos - 1] as number;
		let better = d < before;
		if (d === before) {
			if (!spend(m, RANK, 1 + Math.min(id.length, (top.id[pos - 1] as string).length)))
				return false;
			better = id < (top.id[pos - 1] as string);
		}
		if (!better) break;
		top.d[pos] = before;
		top.id[pos] = top.id[pos - 1] as string;
		pos--;
	}
	top.d[pos] = d;
	top.id[pos] = id;
	return true;
}

`;

/** 把 offer 换成旧的插入写法。 */
function withEarlyOffer(text: string): string {
	const start = text.indexOf("export function offer(");
	const end = text.indexOf("export function similarWithWork(");
	if (start < 0 || end < start) throw new Error("找不到 offer 的位置");
	return text.slice(0, start) + OFFER_BEFORE_FIX + text.slice(end);
}

/** 正例：真实文件、多几行空行和注释、旧的插入写法。 */
export function positives(text: string): Positive[] {
	return [
		{ id: "P1", text },
		{
			id: "P2",
			text: applyEdits(text, [
				rep("export function newTop", "// 空行与注释\n\n\nexport function newTop"),
			]),
		},
		{ id: "P3", text: withEarlyOffer(text) },
	];
}

/** 把一个固定名字改成别的名字：函数、常数、局部变量各一个。 */
export const RENAMES: readonly Renamed[] = [
	{ id: "M1", name: "lowerCodes", from: "lowerCodes", to: "lowerCodesX" },
	{ id: "M2", name: "MAX_CANDIDATES", from: "MAX_CANDIDATES", to: "MAX_NAMES" },
	{ id: "M3", name: "similarWithWork 里的 candidate", from: "candidate", to: "entry" },
];

/** 按词边界整体改名。 */
export function renamed(text: string, item: Renamed): string {
	return text.replace(new RegExp(`\\b${item.from}\\b`, "g"), item.to);
}
