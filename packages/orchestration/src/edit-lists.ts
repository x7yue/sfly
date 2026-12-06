// biome-ignore-all lint/style/useTemplate: 文字按片段拼接，写法固定
import { listedNames } from "./candidates.js";
import type { Meter } from "./similar-ids.js";

export interface NamedNode {
	id: string;
}

/** 报错的文字，加上随报错给出的名字列表。 */
export interface ListFail {
	message: string;
	list: string[];
}

/** 写的是某些节点的显示名称：给出它们的 ID。 */
export function namedNodesFail(id: string, named: readonly NamedNode[], work: Meter): ListFail {
	const listed = listedNames(named, (n) => n.id, work);
	const list: string[] = [];
	for (let i = 0; i < listed.whole; i++) list.push((named[i] as NamedNode).id);
	if (listed.texts.length === 0) {
		return {
			message:
				"节点 " +
				id +
				" 不存在：" +
				id +
				" 是 " +
				named.length +
				" 个节点的显示名称，节点 ID 写其中一个",
			list,
		};
	}
	const hint =
		named.length === 1 && listed.whole === 1
			? "节点 ID 写 " + (listed.texts[0] as string)
			: "有 " + named.length + " 个节点叫这个名字，节点 ID 写其中一个";
	return {
		message:
			"节点 " +
			id +
			" 不存在：" +
			id +
			" 是节点 " +
			listed.texts.join("、") +
			" 的显示名称，" +
			hint,
		list,
	};
}

/** 节点类型没有这个输入：列出声明了的输入名。 */
export function undeclaredInputFail(
	label: string,
	name: string,
	declared: readonly string[],
	work: Meter,
): ListFail {
	const listed = listedNames(declared, (n) => n, work);
	const list: string[] = [];
	for (let i = 0; i < listed.whole; i++) list.push(declared[i] as string);
	const head = "节点类型 " + label + " 没有输入 " + name;
	if (declared.length === 0) return { message: head + "，有：（没有输入）", list };
	if (listed.texts.length === 0) return { message: head, list };
	return { message: head + "，有：" + listed.texts.join("、"), list };
}

export interface MissingInput {
	name: string;
	type: string;
}

/** 节点类型缺少必填输入：列出缺的输入。 */
export function missingInputsFail(
	label: string,
	missing: readonly MissingInput[],
	work: Meter,
): { message: string; missing: MissingInput[] } {
	const listed = listedNames(missing, (m) => m.name + "（" + m.type + "）", work);
	const kept: MissingInput[] = [];
	for (let i = 0; i < listed.whole; i++) kept.push(missing[i] as MissingInput);
	const head = "节点类型 " + label + " 缺少";
	if (listed.texts.length === 0)
		return { message: head + " " + missing.length + " 个必填输入", missing: kept };
	return { message: head + "必填输入：" + listed.texts.join("、"), missing: kept };
}

export interface EdgeLike {
	from: string;
	to: string;
	kind: string;
}

/** 没有这条连线：列出这个端点上已有的连线。 */
export function noEdgeFail(
	edge: string,
	from: string,
	touching: readonly EdgeLike[],
	work: Meter,
): ListFail {
	const listed = listedNames(touching, (e) => e.from + " → " + e.to + "（" + e.kind + "）", work);
	const head = "没有连线 " + edge + "；";
	if (touching.length === 0) return { message: head + from + " 的连线：没有", list: [] };
	if (listed.texts.length === 0)
		return { message: head + from + " 有 " + touching.length + " 条连线", list: [] };
	return { message: head + from + " 的连线：" + listed.texts.join("、"), list: [] };
}
