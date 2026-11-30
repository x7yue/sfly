import { codePointLabel, REJECTED_NAME_CHARACTER, scanCharacters } from "@sfly/schema";

/**
 * 显示「别人写的、平台不保证内容」的文字（Agent 报的名称和版本、节点写的说明和输出、失败原因、日志、产物的名称、节点包的元信息……）
 * 之前先过这里（#699）。页面按文字渲染，终端的转义序列不起作用，但**改变文字方向的控制字符和看不见的字符照样有效**：
 * 一个名字可以倒着显示，旁边的文字也被带着乱序，或者藏着看不见的内容。
 *
 * 做两件事：① 看不见的字符和控制字符写成看得见的样子（`U+202E` 加一句说明）；② 文字的方向隔离在自己的范围里（`UntrustedText`
 * 组件的 `<bdi dir="ltr">`：**基准方向一律是从左到右**，和整个控制台一样；从右到左书写的文字自己成一段，不影响旁边的文字，
 * 也不会因为它在开头就把整行翻过来）。**字符表和位置规则都是 `@sfly/schema` 的 `text-safety.ts` 里那一份**（{@link REJECTED_NAME_CHARACTER}、
 * {@link scanCharacters}；令牌名称、显示名的校验用的也是它，命令行把同一张表写成 `\uXXXX`，控制台写成一小块），这里不另写：
 * 零宽连接符、零宽不连字符、变体选择符三种例外紧跟在一个看得见的字符后面才原样显示（波斯文、带零宽连接符的组合表情、表情的呈现方式），
 * 位置不对的和别的一样写出来。
 *
 * 正常的文字原样显示：中文、表情、从右到左书写的文字。**没有要写出来的字符、也没有从右到左书写的字母的文字不包一层**（{@link isPlainText}）：
 * 它既没有要写出来的东西，也影响不了旁边文字的方向，直接是文字节点，页面上的节点数和原来一样。
 */

/** `line`：单行的名字这一类，所有控制字符都写出来；`text`：可以多行的正文（失败原因、日志、输出），换行和制表符是排版，照常显示。 */
export type UntrustedMode = "line" | "text";

/** 一段文字：原样显示的，或者一个被写出来的字符。 */
export type UntrustedSegment =
	| { kind: "text"; text: string }
	| {
			kind: "hidden";
			codePoint: number;
			/** 写出来的样子：`U+202E`。 */
			label: string;
			/** 一句话说明它是什么（悬停提示和读屏用）。 */
			name: string;
	  };

const ZERO_WIDTH_JOINER = 0x200d;
const ZERO_WIDTH_NON_JOINER = 0x200c;

/** 表里的字符，加上三种例外（它们要看位置）。 */
const SPECIAL = `(?:${REJECTED_NAME_CHARACTER.source})|[\\u200C\\u200D\\uFE00-\\uFE0F]`;
/** 文字里有没有要处理的字符：没有的（几乎所有的文字）直接原样返回，日志这种量大的地方每行只多这一次匹配。 */
const NEEDS_CHECK = {
	line: new RegExp(SPECIAL, "u"),
	text: new RegExp(`(?![\\t\\n])${SPECIAL}`, "u"),
};

/** 一个被写出来的字符是什么（说明里写的，不是拒绝表：表是 `@sfly/schema` 的）。 */
export function hiddenName(codePoint: number, misplaced = false): string {
	const label = codePointLabel(codePoint);
	if (misplaced) {
		const what =
			codePoint === ZERO_WIDTH_JOINER
				? "零宽连接符"
				: codePoint === ZERO_WIDTH_NON_JOINER
					? "零宽不连字符"
					: "变体选择符";
		return `${what}（${label}，位置不对：它只能紧跟在一个看得见的字符后面）`;
	}
	const what = (() => {
		if (codePoint === 0x0a) return "换行";
		if (codePoint === 0x09) return "制表符";
		if (codePoint === 0x0d) return "回车";
		if (codePoint === 0x1b) return "转义字符 ESC（终端控制序列的开头）";
		if (codePoint === 0x7f) return "删除字符 DEL";
		if (codePoint < 0x20 || (codePoint >= 0x80 && codePoint <= 0x9f)) return "控制字符";
		if (codePoint === 0x2028) return "行分隔符";
		if (codePoint === 0x2029) return "段分隔符";
		if (
			(codePoint >= 0x202a && codePoint <= 0x202e) ||
			(codePoint >= 0x2066 && codePoint <= 0x2069) ||
			codePoint === 0x200e ||
			codePoint === 0x200f ||
			codePoint === 0x061c
		) {
			return "文字方向控制字符（会让文字倒着显示）";
		}
		if (codePoint === 0x200b) return "零宽空格";
		if (codePoint >= 0x2060 && codePoint <= 0x2064) return "词连接符或不可见的运算符";
		if (codePoint === 0xfeff) return "字节顺序标记（零宽不换行空格）";
		if (codePoint === 0x00ad) return "软连字符";
		if (codePoint === 0x2800) return "盲文空白";
		if (codePoint >= 0xe0000 && codePoint <= 0xe007f) return "标签字符";
		if (codePoint >= 0xe0100 && codePoint <= 0xe01ef) return "补充的变体选择符";
		if (codePoint >= 0x180b && codePoint <= 0x180f) return "蒙古文的变体选择符或分隔符";
		if (
			codePoint === 0x115f ||
			codePoint === 0x1160 ||
			codePoint === 0x3164 ||
			codePoint === 0xffa0
		) {
			return "填充字符";
		}
		if (codePoint >= 0xd800 && codePoint <= 0xdfff) return "孤立的代理码元（不是合法的文字）";
		return "看不见的字符";
	})();
	return `${what}（${label}）`;
}

/**
 * 显示的写法：`jsonString` 是 JSON 里的一个字符串（版本对比里的默认值、输入值），引号由外面的固定文案加。
 * **先在原字符串的边界上找出要写出来的字符，再把原样显示的那几段按 JSON 转义**（`"` 写成 `\"`，`\` 写成 `\\`）：
 * 先转义再找，开头的零宽连接符前面会多出转义的反斜杠；不转义，内容里的引号、逗号和 JSON 的语法分不开（两个不同的数组显示成一样）。
 */
export interface UntrustedEscape {
	jsonString?: boolean;
}

/** 原样显示的一段按 JSON 字符串的规则转义（不带两边的引号）。要写出来的字符已经切出去了，这里只剩 `"` 和 `\` 要转义。 */
const escapeJsonText = (text: string): string => JSON.stringify(text).slice(1, -1);

/** 把文字切成「原样显示」和「写出来」两种段；没有要处理的字符时就一段（原来的字符串，不复制）。判断是 schema 里的 {@link scanCharacters}。 */
export function untrustedSegments(
	text: string,
	mode: UntrustedMode = "line",
	options: UntrustedEscape = {},
): UntrustedSegment[] {
	const segments = scannedSegments(text, mode);
	return options.jsonString
		? segments.map((s) => (s.kind === "text" ? { kind: "text", text: escapeJsonText(s.text) } : s))
		: segments;
}

function scannedSegments(text: string, mode: UntrustedMode): UntrustedSegment[] {
	if (!NEEDS_CHECK[mode].test(text)) return text === "" ? [] : [{ kind: "text", text }];
	const segments: UntrustedSegment[] = [];
	let shown = "";
	for (const scanned of scanCharacters(text, { layout: mode === "text" })) {
		if (scanned.verdict === "ok") {
			shown += scanned.character;
			continue;
		}
		if (shown !== "") segments.push({ kind: "text", text: shown });
		shown = "";
		segments.push({
			kind: "hidden",
			codePoint: scanned.codePoint,
			label: codePointLabel(scanned.codePoint),
			name: hiddenName(scanned.codePoint, scanned.verdict === "misplaced"),
		});
	}
	if (shown !== "") segments.push({ kind: "text", text: shown });
	return segments;
}

/** 有没有要写出来的字符。 */
export const hasHidden = (text: string, mode: UntrustedMode = "line"): boolean =>
	NEEDS_CHECK[mode].test(text) && untrustedSegments(text, mode).some((s) => s.kind === "hidden");

/**
 * 从右到左书写的字母：希伯来文、阿拉伯文、叙利亚文、塔纳文、恩科文、撒玛利亚文、曼达文，以及它们的补充和表现形式，
 * 加上 U+10800 起的古文字和 U+1E800 起的阿德拉姆文等。**宁可多不可少**：范围按块取（JS 的正则没有双向类别可查），
 * 多包一层只是多一个 `<bdi>`，漏了才会让这一类文字影响旁边的文字。
 */
const RIGHT_TO_LEFT_LETTER =
	/[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

/**
 * 文字能不能直接渲染成文字节点、不包 `<bdi>`：没有要写出来的字符（表里的字符、位置不对的例外字符）、也没有从右到左书写的字母。
 * 这样的文字既没有要写出来的东西，也影响不了旁边文字的方向（基准方向是控制台的从左到右）；几乎所有的文字（中文、英文、表情、
 * 带零宽连接符的组合表情）都是。一次正则匹配，有例外字符时再按位置规则看一遍。
 */
export function isPlainText(text: string, mode: UntrustedMode = "line"): boolean {
	if (RIGHT_TO_LEFT_LETTER.test(text)) return false;
	return !hasHidden(text, mode);
}

/**
 * 纯文字的写法：写出来的字符换成 `⟨U+202E⟩` 这样的一小段字，给没法放组件的地方用（`title`、`aria-label`、提示里的全文、
 * 按文字截断的 `Truncate`）。属性里的文字没有「隔离」的办法，所以先把控制字符换掉：换掉之后里面没有任何控制字符，不会带着旁边乱序。
 */
export function untrustedPlain(
	text: string,
	mode: UntrustedMode = "line",
	options: UntrustedEscape = {},
): string {
	const segments = untrustedSegments(text, mode, options);
	if (segments.length === 1 && segments[0]?.kind === "text") return segments[0].text;
	return segments
		.map((segment) => (segment.kind === "text" ? segment.text : `⟨${segment.label}⟩`))
		.join("");
}

declare const FIXED: unique symbol;

/** 控制台自己的一段固定文案（只能由 {@link fixed} 用不带插值的字面量造出来）。 */
export interface FixedPart {
	readonly fixed: string;
	readonly [FIXED]: true;
}

/** 别人写的一段：显示时**在它自己的边界上**处理（位置规则从这一段的开头算）。 */
export interface UntrustedPart {
	readonly untrusted: string;
	/** JSON 里的一个字符串（{@link untrustedJsonString}）：显示时原样的部分按 JSON 转义。 */
	readonly jsonString?: true;
	/** 单行还是多行；不写是单行（最严）。成员写的字段由字段表定（`lib/member-fields` 的 `member`），不在调用处各写各的。 */
	readonly mode?: UntrustedMode;
}

/**
 * 一句话里的一段（#714）。**默认不可信**：只有 {@link fixed} 造出来的才是固定文案，别的值都要写成 {@link untrusted}。
 * 先把名字拼进整句再整句处理，名字开头的零宽连接符这类（前面拼着「「」这样看得见的字）就漏掉了；模板串里插进去的值也会被当成固定文案。
 * 页面上用 `UntrustedParts`，纯文字出口用 {@link untrustedPartsPlain}。
 */
export type TextPart = FixedPart | UntrustedPart;

/**
 * 固定文案，写成带标签的模板串：fixed`松手`。里面不能插值（插了值类型检查不过，运行时也会抛错）：要放进句子里的值一律用 {@link untrusted}。
 */
export function fixed(strings: TemplateStringsArray, ...values: never[]): FixedPart {
	if (values.length > 0 || strings.length !== 1)
		throw new Error("固定文案里不能插值，值要写成 untrusted(…)");
	return { fixed: strings[0] } as unknown as FixedPart;
}

/** 别人写的一段。 */
export const untrusted = (text: string, mode?: UntrustedMode): UntrustedPart =>
	mode === undefined ? { untrusted: text } : { untrusted: text, mode };

/** 别人写的、JSON 里的一个字符串（键或值）：两边的引号用固定文案加，见 {@link UntrustedEscape}。 */
export const untrustedJsonString = (text: string): UntrustedPart => ({
	untrusted: text,
	jsonString: true,
});

/** 一段是不是固定文案。 */
export const isFixed = (part: TextPart): part is FixedPart => "fixed" in part;

/** 拼成原文（比较、测试用；不用来显示）。JSON 里的字符串按 JSON 转义，拼出来就是那段 JSON。 */
export const partsText = (parts: readonly TextPart[]): string =>
	parts
		.map((part) =>
			isFixed(part)
				? part.fixed
				: part.jsonString
					? escapeJsonText(part.untrusted)
					: part.untrusted,
		)
		.join("");

/** 纯文字出口（`title`、`aria-label`）：别人写的各段分别过 {@link untrustedPlain}，再和固定文案拼起来。 */
export const untrustedPartsPlain = (parts: readonly TextPart[]): string =>
	parts
		.map((part) =>
			isFixed(part)
				? part.fixed
				: untrustedPlain(part.untrusted, part.mode ?? "line", { jsonString: part.jsonString }),
		)
		.join("");

/** 把几段别人写的值用固定的分隔符连起来（节点 ID 的列表……）：每一个值各自是一段，在自己的边界上处理。 */
export function joinUntrusted(values: readonly string[], separator: FixedPart): TextPart[] {
	return joinParts(
		values.map((value) => [untrusted(value)]),
		separator,
	);
}

/** 几段已经按边界分好的文字用固定的分隔符连起来：每段的边界不变。 */
export function joinParts(groups: readonly TextPart[][], separator: FixedPart): TextPart[] {
	return groups.flatMap((group, i) => (i === 0 ? group : [separator, ...group]));
}

/**
 * 多行的正文放进单行的地方（列表里截断的说明）：先把 `mode="text"` 当作排版的那几个字符（换行、制表符、换行前的回车）折成空格，
 * 再按单行处理。正文里合法的换行就不会被写成 `U+000A`；单独的回车、别的控制字符照样写出来。
 */
export const foldTextLayout = (text: string): string => text.replace(/\r\n|\n|\t/g, " ");

// ---------------------------------------------------------------- 别人写的值（#714）

/**
 * 只读地显示一个别人写的值（版本对比的输入值和默认值、运行预设保存的值、失效预设的修复提示、运行抽屉里锁定的值）只有这一个入口：
 * 字符串、数字、布尔、对象、数组都从 {@link valueParts} 出。不要先 `JSON.stringify` 整段再交给组件。
 */
const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 一个值写成一句话的各段：字符串本身是不可信的一段；别的写成 JSON，**每个字符串（键和值）在它自己的边界上**是不可信的一段，
 * 引号、括号、逗号、冒号是固定文案。先整段 `JSON.stringify` 再处理的话，字符串开头的零宽连接符前面多了一个引号，位置规则就判断不到了。
 * 字符串里原样显示的部分照 JSON 转义（{@link untrustedJsonString}）：内容里的 `"`、`,` 和数组的语法分得开。
 */
export function valueParts(value: unknown): TextPart[] {
	return typeof value === "string" ? [untrusted(value)] : jsonParts(value);
}

/** 一个值写成 JSON 的各段（字符串也带引号）：键和字符串各自是一段，标点是固定文案。 */
export function jsonParts(value: unknown): TextPart[] {
	if (typeof value === "string") return [fixed`"`, untrustedJsonString(value), fixed`"`];
	if (Array.isArray(value)) {
		return [fixed`[`, ...joinParts(value.map(jsonParts), fixed`,`), fixed`]`];
	}
	if (isPlainRecord(value)) {
		const entries = Object.entries(value).filter(([, v]) => v !== undefined);
		return [
			fixed`{`,
			...joinParts(
				entries.map(([key, v]) => [fixed`"`, untrustedJsonString(key), fixed`":`, ...jsonParts(v)]),
				fixed`,`,
			),
			fixed`}`,
		];
	}
	// 数字、布尔、null：没有可以藏东西的地方，照样当不可信的一段。
	return [untrusted(JSON.stringify(value) ?? String(value))];
}
