import { NODE_DEFAULTS, NODE_KIND_LABEL } from "@sfly/orchestration";
import { REMOVED_NODE_KIND_NAMES, type RemovedNodeKind, removedKindLabel } from "@sfly/schema";
import {
	BanIcon,
	CircleStopIcon,
	CornerDownRightIcon,
	type IconComponent,
	PackageIcon,
	PlayIcon,
	SplitIcon,
} from "@/components/ui/icon";
import type { DocNode } from "./flow";

/**
 * 节点种类的名称与图标。图标出现在节点卡片头部（语义缩放时也保留，缩小后仍能分辨种类）和添加节点菜单里，
 * 取代以前需要记忆的两字母代号。
 */
const KIND_ICONS = {
	entry: PlayIcon,
	package: PackageIcon,
	async: SplitIcon,
	subflow_entry: CornerDownRightIcon,
	stop_subflow: CircleStopIcon,
} as const;

/** 已移除种类的节点（ADR 0028）：名称是「已移除的节点类型」加它当时的种类名，图标统一用禁止符号。 */
const REMOVED_KIND_META = Object.fromEntries(
	REMOVED_NODE_KIND_NAMES.map((kind) => [kind, { label: removedKindLabel(kind), icon: BanIcon }]),
) as Record<RemovedNodeKind, { label: string; icon: IconComponent }>;

export const KIND_META: Record<DocNode["kind"], { label: string; icon: IconComponent }> = {
	...REMOVED_KIND_META,
	entry: { label: NODE_KIND_LABEL.entry, icon: KIND_ICONS.entry },
	package: { label: NODE_KIND_LABEL.package, icon: KIND_ICONS.package },
	async: { label: NODE_KIND_LABEL.async, icon: KIND_ICONS.async },
	subflow_entry: { label: NODE_KIND_LABEL.subflow_entry, icon: KIND_ICONS.subflow_entry },
	stop_subflow: { label: NODE_KIND_LABEL.stop_subflow, icon: KIND_ICONS.stop_subflow },
};

/**
 * 备注的第一句：第一行里到第一个句末标点（。！？!?，或后面是空白、行尾的 `.`）为止，带上这个标点；没有句末标点时是整个第一行。
 * `note` 是去掉首尾空白、不为空的备注。
 */
export function firstSentence(note: string): string {
	const [line = ""] = note.split("\n", 1);
	const end = /[。！？!?]|\.(?=\s|$)/.exec(line);
	return (end ? line.slice(0, end.index + end[0].length) : line).trim();
}

/**
 * 卡片第二行写什么（docs/DESIGN-SYSTEM.md §2.3，#820）：节点类型的标题（`caption`：包节点类型的标题、入口、异步任务……，
 * 见 `@sfly/orchestration` 的 `nodeCardText`）；它已经写在卡片标题里（没有显示名称的包节点、入口、异步任务）时是备注的第一句；
 * 都没有时是节点 ID。`note` 是去掉首尾空白的备注，没写时为 undefined。参数和引用的细节在检查器里看。
 */
export function cardSubtitle(card: {
	id: string;
	title: string;
	caption: string | undefined;
	note: string | undefined;
}): { text: string; source: "type" | "note" | "id" } {
	if (card.caption !== undefined && card.caption !== card.title) {
		return { text: card.caption, source: "type" };
	}
	if (card.note) return { text: firstSentence(card.note), source: "note" };
	return { text: card.id, source: "id" };
}

/**
 * 卡片上的节点 ID 拆成两段（docs/DESIGN-SYSTEM.md §6.5「标识符保留结尾」）：开头那段放不下时截断，结尾那段始终显示，
 * 省略号因此落在中间。结尾按 `_` `-` `.` 分段保留整段，不把单词从中间切开：最后一段（`_monitor`）；
 * 最后一段很短（`_1`、`_v2`）时再带上前一段（`_subflow_1`、`_atx_v2`），这样 `stop_subflow_1` 和
 * `stop_subflow_2`、`order_monitor` 和 `resource_monitor` 截断后仍分得开。没有分隔符的 ID 保留结尾 6 个字符。
 * 全文在卡片的读屏名称和悬停提示里。
 */
export function idParts(id: string): { head: string; tail: string } {
	// 开头只剩一两个字时不拆：省略号本身就占一个字宽，截掉一两个字省不出地方，开头那段的最小宽度还会撑出空隙
	// （「cleanup」显示成「c leanup」）。
	const cut = (at: number) =>
		at <= 2 ? { head: "", tail: id } : { head: id.slice(0, at), tail: id.slice(at) };
	const seps = [...id.matchAll(/[_.-]/g)].map((m) => m.index).filter((i) => i > 0);
	if (seps.length === 0) return id.length > 6 ? cut(id.length - 6) : { head: "", tail: id };
	const last = seps.at(-1) ?? 0;
	const before = seps.at(-2);
	if (id.length - last <= 3 && before !== undefined && id.length - before <= 12) return cut(before);
	return cut(last);
}

/** 卡片右上角的一个标签。`untrusted`：文字是别人写的（Agent 名），显示时要经 `UntrustedText`；其余是控制台自己的写法。 */
export interface NodeTag {
	text: string;
	untrusted?: true;
}

/** 卡片右上角的标签：always、另选的 Agent、重试次数。 */
export function nodeTags(node: DocNode): NodeTag[] {
	const tags: NodeTag[] = [];
	if (node.kind === "package") {
		if (node.retries !== undefined && node.retries !== NODE_DEFAULTS.retries) {
			tags.push({ text: `重试 ${node.retries}` });
		}
		if (node.agent) tags.push({ text: node.agent, untrusted: true });
	}
	if ("always" in node && node.always) tags.push({ text: "always" });
	return tags;
}
