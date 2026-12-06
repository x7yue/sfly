/** 一个已经统计过大小的输入：`exact` 为 false 时 `bytes` 是下界（「至少」）。 */
export interface InputSizeSummary {
	name: string;
	bytes: number;
	exact: boolean;
}

export interface InputsTooLargeSummary {
	/** 说明里的主语，例如「节点 sink（harden-probe/sink）」，由调用方拼。 */
	subject: string;
	/** 超限的是什么：派发的整条消息，还是解析之后的输入合计。 */
	of: "message" | "inputs";
	size: number;
	/** `size` 是不是精确值；false 时写「至少」。 */
	exact: boolean;
	limit: number;
	/** 已经统计过的输入，调用方给最大的几个（最多显示三个）。 */
	inputs: readonly InputSizeSummary[];
	/** 没有统计到的输入个数。 */
	unlisted: number;
	/** 还有其他输入没有列出。 */
	more?: boolean;
}

const MIB = 1024 * 1024;
const SHOWN = 3;
const NAME_SHOWN_CHARS = 64;

const mib = (bytes: number): string => (bytes / MIB).toFixed(2);

/** 说明里显示的名字的长度封顶（UTF-8，含省略号）。 */
export const SHOWN_NAME_MAX_BYTES = 256;

const ELLIPSIS = "…";
const ELLIPSIS_BYTES = 3;
const encoder = new TextEncoder();

/**
 * 说明里显示的名字（节点、输入的名字）：过长时截短，超出的部分换成省略号。节点 ID、子流程名称本身没有别的长度限制，
 * 写进说明之前都经这里。
 */
export function shownName(name: string): string {
	const chars = Array.from(name);
	const base = chars.length > NAME_SHOWN_CHARS ? chars.slice(0, NAME_SHOWN_CHARS) : chars;
	let bytes = encoder.encode(base.join("")).length;
	const cut = chars.length > base.length;
	if (!cut && bytes <= SHOWN_NAME_MAX_BYTES) return name;
	while (bytes + ELLIPSIS_BYTES > SHOWN_NAME_MAX_BYTES) {
		const last = base.pop() ?? "";
		bytes -= encoder.encode(last).length;
	}
	return `${base.join("")}${ELLIPSIS}`;
}

/**
 * 输入太大时的失败说明：只有大小，没有任何值。派发前的检查（apps/server）和解析输入时的字节检查共用这一份文字，
 * 调用方只交大小摘要，不构造全部输入。
 */
export function inputsTooLargeMessage(summary: InputsTooLargeSummary): string {
	const { subject, of, size, exact, limit, inputs, unlisted, more = false } = summary;
	const atLeast = exact ? "" : "至少";
	const what = of === "message" ? "派发消息" : "输入合计";
	const head =
		`${shownName(subject)}的输入太大，没有派发：${what}${atLeast} ${size} 字节（约 ${mib(size)} MiB），` +
		`超过上限 ${limit} 字节（${mib(limit)} MiB，Agent 一次最多收这么多）。`;
	const fix =
		"把大的数据存成产物（ctx.artifacts.save），输入里传产物引用；或者把节点拆开，每个只接需要的输出。";
	if (inputs.length === 0) {
		const detail =
			unlisted > 0
				? `没有逐输入列出（共 ${unlisted} 个输入）。`
				: more
					? "没有逐输入列出（还有其他输入没有统计）。"
					: "没有逐输入列出。";
		return `${head}\n${detail}\n${fix}`;
	}
	const top = [...inputs]
		.sort((a, b) => b.bytes - a.bytes)
		.slice(0, SHOWN)
		.map((i) => `${shownName(i.name)} ${i.exact ? "" : "至少 "}${mib(i.bytes)} MiB`)
		.join("、");
	if (more) {
		const rest = unlisted > 0 ? `${unlisted} 个` : "其他";
		return `${head}\n最大的几个：${top}（已统计 ${inputs.length} 个输入，另有${rest}输入没有统计）。\n${fix}`;
	}
	const total = inputs.length + unlisted;
	const rest = unlisted > 0 ? `，另有 ${unlisted} 个输入没有统计` : "";
	return `${head}\n最大的几个：${top}（共 ${total} 个输入${rest}）。\n${fix}`;
}
