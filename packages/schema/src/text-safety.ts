/**
 * 会出现在「经 …」、作者、命令行和日志里的名字（令牌的名称、用户的显示名、初始管理员的显示名）能有哪些字符。
 *
 * **目标只有一个：名字不能在控制台和终端里倒着显示、藏字、换行。** 「藏字」包括往 AI 助手的上下文里塞看不见的话：名字会经命令行
 * 的输出进到助手读到的内容里。不承诺「看起来一模一样的名字不能同时有效」：同一个字的预组合和分解写法、西里尔字母冒充拉丁字母这类
 * 看得见的字符，都不在这里拦（要拦得做规范化、唯一约束、处理已有的数据，不是这个检查的事）。
 *
 * **拒绝的是下面这张明确的表（写成码位范围，不依赖运行时的 Unicode 版本），不是某个 Unicode 类别**：
 * - C0 控制字符（U+0000–U+001F：NUL、制表、换行、回车、转义序列 ESC……）、DEL（U+007F）、C1 控制字符（U+0080–U+009F）：
 *   会把终端和日志弄乱；
 * - 行分隔符、段分隔符（U+2028、U+2029）：换行；
 * - **孤立的代理码元**（U+D800–U+DFFF，不成对的）：不是合法的文字，进了数据库和 JSON 之后各处的表现不一致；
 * - **盲文空白 U+2800**：看起来是空的，只由它组成的名字和空名字一样；
 * - **两组格式控制字符**（不是「默认可忽略」的码位，但和它们一样不占位置、只由它们组成的名字看起来是空的，也能当例外的载体）：
 *   行间注释的锚点 U+FFF9–U+FFFB、埃及象形文字的格式控制 U+13430–U+1343F；别的不在默认可忽略里的格式字符（数字前面的符号
 *   U+0600–U+0605 这类）正常显示、看得见，不拦；
 * - **默认可忽略的码位**（Unicode 的 `Default_Ignorable_Code_Point`，含其中未分配的）：渲染时看不见，包括零宽空格（U+200B）、
 *   词连接符和不可见的运算符（U+2060–U+2064）、软连字符（U+00AD）、字节顺序标记（U+FEFF）、双向文字的控制字符（嵌入和覆盖
 *   U+202A–U+202E、隔离 U+2066–U+2069、方向标记 U+200E、U+200F、U+061C：让名字倒着显示）、各种填充符（U+115F、U+1160、
 *   U+3164、U+FFA0）、蒙古文的自由变体选择符（U+180B–U+180F）、**标签字符（U+E0000–U+E007F：能在名字后面拼出一整句看不见的
 *   英文）和补充的变体选择符（U+E0100–U+E01EF：能逐字节编码任意数据）**，等等。完整的范围见 {@link REJECTED_NAME_CHARACTER}；
 *
 * **三种例外**（也是默认可忽略的码位，但正常的文字和表情要用它们），**必须紧跟在一个看得见的字符后面**，这样名字不会因为它们
 * 变成一串看不见的东西：
 * - 零宽连接符（U+200D）、零宽不连字符（U+200C）：波斯文、僧伽罗文、印地文，带零宽连接符的组合表情（👩‍💻）。它前面紧挨着的
 *   必须是一个看得见的字符（不在拒绝表里、不是这三种例外、不是空白：不能在名字开头，不能连着出现，不能接在空白后面）；
 *   表情里零宽连接符（只有它，零宽不连字符不行）前面可以是一个变体选择符（🏳️‍🌈、❤️‍🔥 是「字符 + 变体选择符 + 零宽连接符」），变体选择符本身要紧跟在字符后面；
 * - 变体选择符 U+FE00–U+FE0F（表情的呈现方式）：同样必须紧跟在一个这样的字符后面，一个字符后面最多一个；它后面只能接零宽连接符。
 *
 * 空白不是看得见的字符，**空白之后的状态和名字开头一样**：例外不能挂在空白上（否则名字后面可以挂一串「空白 + 例外」，看起来只是几个空格）。
 * 结尾的零宽连接符照旧放行：有的文字的词尾要用它（它前面是一个看得见的字符就行）。
 *
 * **名字去掉首尾空白之后至少要有一个看得见的字符**（不在拒绝表里、不是三种例外、不是空白）：只由空白和例外组成的名字看起来是空的。
 *
 * **代价**：标签字符和补充的变体选择符一律拒绝，所以英格兰、苏格兰这类子区域旗（靠标签字符拼出来）和少数靠补充的变体选择符区分
 * 写法的汉字，名字里用不了；蒙古文的自由变体选择符（U+180B–U+180D、U+180F）和元音分隔符（U+180E）也被拒绝，传统蒙古文的名字
 * 用得到它们；行间注释的锚点和埃及象形文字的格式控制同样不能用。有真实的使用者提出来再放开。
 *
 * **报错里的「第几个字符」**按码位数（不是 UTF-16 的个数），从去掉首尾空白之后的第一个字符算起：一个带零宽连接符的表情会算成好几个字符。
 */

/**
 * 一个字符就拒绝的那张表：`\p{Cc}` 是 C0（U+0000–U+001F）、DEL（U+007F）、C1（U+0080–U+009F）；其余是行分隔符、段分隔符，
 * 和 `Default_Ignorable_Code_Point` 去掉三种例外（U+200C、U+200D、U+FE00–U+FE0F）：
 * U+00AD、U+034F、U+061C、U+115F–U+1160、U+17B4–U+17B5、U+180B–U+180F、U+200B、U+200E–U+200F、U+202A–U+202E、
 * U+2060–U+206F（含未分配的 U+2065）、U+2800（盲文空白）、U+3164、U+FEFF、U+FFA0、U+FFF0–U+FFF8（未分配）、U+FFF9–U+FFFB（行间注释的锚点）、U+13430–U+1343F（埃及象形文字的格式控制）、U+1BCA0–U+1BCA3、
 * U+1D173–U+1D17A、U+E0000–U+E0FFF（标签字符、补充的变体选择符和中间未分配的）、U+D800–U+DFFF（孤立的代理码元；成对的在 `for…of` 里是一个字符，不算）。
 */
export const REJECTED_NAME_CHARACTER =
	// biome-ignore lint/suspicious/noMisleadingCharacterClass: 表里是一个一个的码位（含组合用的 U+034F），每个单独就拒绝，不是想匹配「字符加组合符」
	/[\p{Cc}\u00AD\u034F\u061C\u115F-\u1160\u17B4-\u17B5\u180B-\u180F\u200B\u200E-\u200F\u2028-\u2029\u202A-\u202E\u2060-\u206F\u2800\u3164\uFEFF\uFFA0\uFFF0-\uFFFB\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0000}-\u{E0FFF}\uD800-\uDFFF]/u;

/**
 * 名字首尾可以忽略（场景文档里的名字）或要拒绝（产物的名称）的空白：Unicode 的 White_Space 里**不在拒绝表里**的那些，写明码位
 * （#936 第 3 轮）。检查名字的代码不用运行时的 `trim()`：JS 的 `trim()` 会去掉制表符、换行、U+2028、U+2029、U+FEFF，这些都在拒绝表里，
 * 先 trim 再过表就在首尾给它们开了口子；Python 的 `strip()` 又是另一组。Python 一端（`sdk/python/src/sfly/name_rule.py` 的
 * `EDGE_WHITESPACE`）是同一份，测试从这里读出来对照。
 */
export const NAME_EDGE_WHITESPACE: readonly number[] = [
	0x0020, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008,
	0x2009, 0x200a, 0x202f, 0x205f, 0x3000,
];

const EDGE_WHITESPACE = new Set(NAME_EDGE_WHITESPACE);

/** 去掉首尾 {@link NAME_EDGE_WHITESPACE} 里的空白（只去这些，拒绝表里的字符留着，交给 {@link nameProblem}）。 */
export function withoutEdgeWhitespace(text: string): string {
	const characters = Array.from(text);
	let start = 0;
	let end = characters.length;
	while (start < end && EDGE_WHITESPACE.has(characters[start]?.codePointAt(0) as number)) start++;
	while (end > start && EDGE_WHITESPACE.has(characters[end - 1]?.codePointAt(0) as number)) end--;
	return characters.slice(start, end).join("");
}

/**
 * 名字首尾有没有 {@link NAME_EDGE_WHITESPACE} 里的空白（#791）：Agent 读 `agent.env` 时会去掉每个值两侧的空白，
 * 签发时若不拒，Hello 报的名字就和凭据上的对不上，怎么重启都连不上。签发凭据的三处（控制面接口、命令行、
 * 控制台）一起拒；已经签发的老凭据（首尾带空白的）照旧能列出、吊销（见 `AgentNameParams`）。
 */
export const hasEdgeWhitespace = (text: string): boolean => withoutEdgeWhitespace(text) !== text;

/** {@link hasEdgeWhitespace} 的说明：`what` 是「Agent 的名称」这样的主语。 */
export const edgeWhitespaceMessage = (what: string): string =>
	`${what}首尾不能有空白（Agent 读 agent.env 时会去掉两侧空白，连接时报的名字和凭据对不上）`;

/**
 * 名字首尾有没有引号（`'` 或 `"`，#791 第 5 轮）：`agent.env` 一行是 `KEY=VALUE`，Agent 读它时会把**成对的首尾引号**剥掉
 * （`agent/src/home.rs` 的 `parse_env_file`），`'abc'` 报上来是 `abc`，`''` 直接变成空值丢掉。签发时若不拒，Hello 报的名字
 * 就和凭据上的对不上，永远连不上——和首尾空白是同一类故障，只是触发条件不同。签发凭据的三处一起拒；中间有引号的名字
 * （`a'b`）不受影响，照常能签发。
 */
export const hasEdgeQuote = (text: string): boolean =>
	text.startsWith("'") || text.endsWith("'") || text.startsWith('"') || text.endsWith('"');

/** {@link hasEdgeQuote} 的说明：`what` 是「Agent 的名称」这样的主语。 */
export const edgeQuoteMessage = (what: string): string =>
	`${what}首尾不能是引号（Agent 读 agent.env 时会剥掉成对的首尾引号，连接时报的名字和凭据对不上）`;

/**
 * `x-sfly-client` 里 `agent/<名称>` 的名称（经哪个 AI 编程助手）：客户端自己报的、存下来、之后显示给别人（命令行、控制台）的标注，
 * 所以只留字母、数字和 `.` `_` `+` `-`，最多 64 个字符；别的不存（整段丢掉，不让请求失败）。库里已有的旧值显示时也按它判断。
 * 比名字的那张表更严：它是工具的名字，不是人写的话，不需要中日韩的文字。
 */
export const VIA_NAME_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/;

/**
 * 请求头里有 `agent/` 但名称不合格时，控制面存下的固定值：不可能是合格的名称（`?` 不在 {@link VIA_NAME_PATTERN} 里），
 * 所以控制台和命令行「不合格的显示未知」的判断自然覆盖它，和库里升级之前存下的不合格旧值显示一样；
 * 请求头里没有 `agent/` 的照旧没有标注（null）。
 */
export const VIA_UNKNOWN = "?";

/** Agent 的名称的长度上限（字符数）：和令牌的名称一样；Hello 里的名称和给 Agent 签发凭据时的名称都用它。 */
export const AGENT_NAME_MAX_LENGTH = 64;

const ZERO_WIDTH_JOINER = 0x200d;
const ZERO_WIDTH_NON_JOINER = 0x200c;
const isVariationSelector = (codePoint: number): boolean =>
	codePoint >= 0xfe00 && codePoint <= 0xfe0f;
const isJoiner = (codePoint: number): boolean =>
	codePoint === ZERO_WIDTH_JOINER || codePoint === ZERO_WIDTH_NON_JOINER;
const WHITE_SPACE = /^\p{White_Space}$/u;

/** 名字里第一个不合格的地方（序号从 1 起，按字符数，不是 UTF-16 的个数）。 */
export type NameProblem =
	| { kind: "rejected"; position: number; codePoint: number }
	| { kind: "misplaced"; position: number; codePoint: number }
	| { kind: "no_visible" };

/**
 * 前一个字符的状态：下一个字符是例外时看它。`start`：名字开头，或者前一个是空白（空白不能当例外的载体）；`base`：看得见的字符；
 * `joiner`：零宽连接符或零宽不连字符；`variation_of_base`：紧跟在看得见的字符后面的变体选择符。
 */
type Previous = "start" | "base" | "joiner" | "variation_of_base";

/**
 * 一个字符怎么判：`ok` 合格；`rejected` 在拒绝表里（{@link REJECTED_NAME_CHARACTER}）；`misplaced` 是三种例外之一但位置不对。
 * `visible`：它是一个看得见的字符（不是空白、不是三种例外、没有被拒绝）：名字里要有至少一个。
 */
export interface ScannedCharacter {
	character: string;
	codePoint: number;
	verdict: "ok" | "rejected" | "misplaced";
	visible: boolean;
}

/**
 * **位置规则只有这一份**：先看每个字符在不在拒绝表里，再看三种例外的位置（紧跟在一个看得见的字符后面）。名字的检查（{@link nameProblem}）
 * 和控制台显示别人写的文字时哪些字符要写出来（`apps/web/src/lib/untrusted-text.ts`）用的都是它，不各抄一份。
 * 逐个字符给出判断（按码位，不是 UTF-16 的个数），调用方可以在第一个不合格的地方停下。
 *
 * `layout`：换行（`\n`）、制表符（`\t`）和换行前的回车（`\r\n` 里的 `\r`）是排版，合格，状态回到「开头」，不算看得见的字符；
 * 只给可以多行的正文用（控制台的失败原因、日志、输出），名字不传。
 */
export function* scanCharacters(
	text: string,
	options: { layout?: boolean } = {},
): Generator<ScannedCharacter, void, undefined> {
	const characters = options.layout ? Array.from(text) : undefined;
	let previous: Previous = "start";
	let index = 0;
	for (const character of text) {
		const codePoint = character.codePointAt(0) as number;
		const next = characters?.[++index];
		if (
			options.layout &&
			(codePoint === 0x0a || codePoint === 0x09 || (codePoint === 0x0d && next === "\n"))
		) {
			previous = "start";
			yield { character, codePoint, verdict: "ok", visible: false };
			continue;
		}
		if (REJECTED_NAME_CHARACTER.test(character)) {
			previous = "start";
			yield { character, codePoint, verdict: "rejected", visible: false };
		} else if (isJoiner(codePoint)) {
			// 前面是一个看得见的字符；零宽连接符前面也可以是紧跟在字符后面的一个变体选择符（❤️‍🔥），零宽不连字符不行。
			// 不能在开头，不能连着出现，不能接在空白后面。**结尾的零宽连接符照旧放行**：有的文字的词尾要用它。
			const afterVariation = previous === "variation_of_base" && codePoint === ZERO_WIDTH_JOINER;
			if (previous !== "base" && !afterVariation) {
				previous = "start";
				yield { character, codePoint, verdict: "misplaced", visible: false };
			} else {
				previous = "joiner";
				yield { character, codePoint, verdict: "ok", visible: false };
			}
		} else if (isVariationSelector(codePoint)) {
			// 紧跟在一个字符后面，一个字符后面最多一个。
			if (previous !== "base") {
				previous = "start";
				yield { character, codePoint, verdict: "misplaced", visible: false };
			} else {
				previous = "variation_of_base";
				yield { character, codePoint, verdict: "ok", visible: false };
			}
		} else {
			// 空白之后的状态和开头一样：例外不能挂在空白上。
			const space = WHITE_SPACE.test(character);
			previous = space ? "start" : "base";
			yield { character, codePoint, verdict: "ok", visible: !space };
		}
	}
}

/**
 * 名字里第一个不合格的地方；没有问题时为 undefined。名字不含任何字符（空串）时没有问题（「不能为空」由各处自己的长度检查说）。
 * 判断见 {@link scanCharacters}，最后看有没有看得见的字符。
 */
export function nameProblem(text: string): NameProblem | undefined {
	let position = 0;
	let visible = false;
	for (const scanned of scanCharacters(text)) {
		position++;
		if (scanned.verdict !== "ok") {
			return { kind: scanned.verdict, position, codePoint: scanned.codePoint };
		}
		if (scanned.visible) visible = true;
	}
	if (position > 0 && !visible) return { kind: "no_visible" };
	return undefined;
}

/**
 * 按名字放进请求路径的名字（Agent、飞书机器人、项目密钥，#791）不能是 `.` 或 `..`：路径里的这两段会被浏览器和 HTTP 客户端
 * 规范化掉（`/agents/../credentials` 变成别的路径），按名字定位不到它。
 */
export const isDotSegment = (name: string): boolean => name === "." || name === "..";

/** {@link isDotSegment} 的说明：`what` 是「Agent 的名称」这样的主语。 */
export const dotSegmentMessage = (what: string): string =>
	`${what}不能是 . 或 ..（放进请求路径会被改写成别的路径）`;

/** 「第几个字符」怎么数，跟在每一条说出位置的报错后面（带零宽连接符的表情会算成好几个字符）。 */
const POSITION_NOTE = "（第几个字符按码位数，从去掉首尾空白之后的第一个算起）";

const REJECTED_NAME_CHARACTERS_GLOBAL = new RegExp(REJECTED_NAME_CHARACTER.source, "gu");

/**
 * 长的自由文字（给人读的说明、原因这一类，不是名字）里的表里的字符，写成看得见的 `\uXXXX`（补充平面的写成 `\u{XXXXX}`）再存，
 * 不整段丢掉：说明还看得懂，读的人看得出这里原来有东西。`keep` 里的字符保留（默认换行和制表符：多行的说明要用）。
 * 成对的代理码元是一个字符，不受影响；零宽连接符、零宽不连字符、变体选择符不在表里，原样。
 */
export function escapeUnsafeCharacters(text: string, keep = "\t\n"): string {
	return text.replace(REJECTED_NAME_CHARACTERS_GLOBAL, (character) => {
		if (keep.includes(character)) return character;
		const codePoint = character.codePointAt(0) as number;
		const hex = codePoint.toString(16).padStart(4, "0");
		return codePoint > 0xffff ? `\\u{${hex}}` : `\\u${hex}`;
	});
}

/** `U+200B` 这样写的码位。 */
export const codePointLabel = (codePoint: number): string =>
	`U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;

/**
 * 名字不合格时给调用方看的说明（令牌的名称、显示名、初始管理员的显示名共用同一句）；`what` 是「令牌的名称」「显示名」，
 * 没有问题时为 undefined。被拒的几乎都看不见，所以说出是第几个字符、是哪个码位：使用者才知道要删什么。
 */
export function unsafeNameProblem(what: string, text: string): string | undefined {
	const problem = nameProblem(text);
	return problem === undefined ? undefined : describeNameProblem(what, problem);
}

/** 名字的规则，不指具体的名字（导出的接口说明里写这一句；真正拒绝时说的是 {@link unsafeNameProblem}，带第几个字符、哪个码位）。 */
export const nameRule = (what: string): string =>
	`${what}里不能有控制字符（换行、转义序列等）、双向文字的控制字符和零宽空格这类看不见的字符；零宽连接符、零宽不连字符和变体选择符只能紧跟在一个看得见的字符后面；要有至少一个看得见的字符`;

/**
 * zod 的 `refine` 的第二个参数：不合格时的说明带第几个字符、哪个码位（{@link unsafeNameProblem}）；导出的接口说明里没有具体的名字，写规则
 * （{@link nameRule}）。`refine((name) => nameProblem(name) === undefined, nameRefinement("显示名"))`。
 */
export const nameRefinement = (what: string) => ({
	error: (issue: { input?: unknown }): string =>
		(typeof issue.input === "string" ? unsafeNameProblem(what, issue.input) : undefined) ??
		nameRule(what),
});

/** {@link nameProblem} 找到的问题写成给调用方看的一句话（{@link unsafeNameProblem} 用它；要自己加说明的调用方先取问题再用它）。 */
export function describeNameProblem(
	what: string,
	problem: NameProblem,
	/** 「第几个字符」从哪里数起的说明；不给时是「去掉首尾空白之后」。原样检查、不去首尾空白的（产物的名称）传 {@link POSITION_FROM_START}。 */
	positionNote: string = POSITION_NOTE,
): string {
	if (problem.kind === "no_visible") return `${what}里没有看得见的字符`;
	const where = `${what}的第 ${problem.position} 个字符是 ${codePointLabel(problem.codePoint)}`;
	return problem.kind === "rejected"
		? `${where}：名字里不能有控制字符、双向文字的控制字符和零宽空格这类看不见的字符${positionNote}`
		: `${where}：零宽连接符、零宽不连字符和变体选择符只能紧跟在一个看得见的字符后面（不能在名字开头，不能连着出现，不能接在空白后面；变体选择符后面只能接零宽连接符）${positionNote}`;
}

/** 原样检查（不去首尾空白）的名字的「第几个字符」说明：从第一个字符数起。 */
export const POSITION_FROM_START = "（第几个字符按码位数，从名称的第一个字符算起）";
