import { Fragment, type ReactNode } from "react";
import { MEMBER_FIELD, type MemberField } from "#/lib/member-fields";
import {
	isFixed,
	isPlainText,
	type TextPart,
	type UntrustedEscape,
	type UntrustedMode,
	untrustedPlain,
	untrustedSegments,
} from "#/lib/untrusted-text";

/**
 * 显示「别人写的、平台不保证内容」的文字的公共组件（docs/DESIGN-SYSTEM.md §6.8「不可信的文字」，#699）：Agent 报的名称和版本、节点写的
 * 说明和输出、失败原因和出错位置、日志、动作的名称和字段、产物的名称、节点包的元信息、接口的错误信息……**这一类文字只经它显示**：
 *
 * - **文字方向隔离在自己的范围里，基准方向一律是从左到右**（`<bdi dir="ltr">`）：从右到左书写的文字自己成一段，不影响旁边的文字，
 *   也不会因为它在开头就把整行翻过来；整个控制台就是从左到右的基准方向，所以任何文字的显示都和不经它时一样，只是影响不到旁边了；
 * - **看不见的字符和控制字符写成看得见的样子**（`U+202E` 一小块，悬停和读屏有一句说明，选中复制出去是 `⟨U+202E⟩`）：改变文字方向的
 *   控制字符、零宽字符、终端的转义字符都不再生效，也藏不了内容。字符表和位置规则是 `@sfly/schema` 的 `text-safety.ts` 里那一份（见 `lib/untrusted-text`）；
 * - **普通的文字不包一层**：没有要写出来的字符、也没有从右到左书写的字母时，直接是文字节点（页面上的节点数和原来一样）。
 *
 * `mode`：`line`（默认）单行的名字，所有控制字符都写出来；`text` 可以多行的正文（失败原因、日志、输出），换行和制表符照常。
 * 属性里（`title`、`aria-label`）和按文字截断的地方放不了组件：用 `lib/untrusted-text` 的 `untrustedPlain`，或 `Truncate` 的 `untrusted`。
 */
export function UntrustedText({
	text,
	mode = "line",
	isolated = false,
	jsonString = false,
	mark = "",
}: {
	text: string;
	mode?: UntrustedMode;
	/** JSON 里的一个字符串：原样显示的部分按 JSON 转义（见 `UntrustedEscape`）。 */
	jsonString?: UntrustedEscape["jsonString"];
	/** 外面已经是一个从左到右、隔离的元素（`Truncate untrusted` 的截断层：`dir="ltr"` 加 `unicode-bidi: isolate`）：不再包 `<bdi>`。 */
	isolated?: boolean;
	/** 要高亮的关键字（搜索日志时）：不区分大小写的纯子串，和控制面的匹配规则一样；高亮仍然在不可信文字的处理之内。 */
	mark?: string;
}) {
	const plain = isPlainText(text, mode);
	if (plain && !mark) return jsonString ? untrustedPlain(text, mode, { jsonString }) : text;
	const parts = plain
		? [marked(text, mark)]
		: untrustedSegments(text, mode, { jsonString }).map((segment, index) =>
				segment.kind === "text" ? (
					// biome-ignore lint/suspicious/noArrayIndexKey: 段按顺序切出来，文字变了整个重排
					<Fragment key={index}>{marked(segment.text, mark)}</Fragment>
				) : (
					<HiddenCharacter
						// biome-ignore lint/suspicious/noArrayIndexKey: 同上
						key={index}
						label={segment.label}
						name={segment.name}
					/>
				),
			);
	return isolated ? <>{parts}</> : <bdi dir="ltr">{parts}</bdi>;
}

/**
 * 把 `text` 里每一处 `mark`（不区分大小写的纯子串）包成 `<mark>`，其余照原样。
 * 小写之后长度变了（极少数字符的小写映射比原来长）时不切：切出来的位置对不上原文，宁可不高亮。
 */
function marked(text: string, mark: string) {
	if (!mark) return text;
	const haystack = text.toLowerCase();
	const needle = mark.toLowerCase();
	if (haystack.length !== text.length || !haystack.includes(needle)) return text;
	const parts: ReactNode[] = [];
	let from = 0;
	for (;;) {
		const at = haystack.indexOf(needle, from);
		if (at < 0) break;
		if (at > from) parts.push(text.slice(from, at));
		parts.push(
			<mark
				key={at}
				data-log-match
				className="rounded-[2px] bg-warn-fill px-px text-inherit [unicode-bidi:isolate]"
			>
				{text.slice(at, at + needle.length)}
			</mark>,
		);
		from = at + needle.length;
	}
	if (parts.length === 0) return text;
	if (from < text.length) parts.push(text.slice(from));
	return parts;
}

/**
 * 一个被写出来的字符：自己是从左到右的一小块，不被周围文字的方向带乱。选中复制出去的文字带尖括号（`⟨U+202E⟩`，
 * 和属性里 `untrustedPlain` 的写法一致）：不带的话，和原文里本来就写着「U+202E」的分不开。括号只给复制用（`sr-only`），显示不变。
 */
function HiddenCharacter({ label, name }: { label: string; name: string }) {
	return (
		<span
			dir="ltr"
			data-slot="hidden-character"
			title={name}
			role="img"
			aria-label={name}
			className="mx-px inline-block rounded-sm border border-border-strong bg-raised px-1 align-baseline font-mono text-[0.85em] leading-none whitespace-nowrap text-fg-2 not-italic [unicode-bidi:isolate]"
		>
			<span className="sr-only">⟨</span>
			{label}
			<span className="sr-only">⟩</span>
		</span>
	);
}

/**
 * 一句拼着别人写的名字的话（{@link TextPart}）：固定文案原样，别人写的各段各自经 {@link UntrustedText}，在名字自己的边界上判断。
 */
export function UntrustedParts({ parts }: { parts: readonly TextPart[] }) {
	return (
		<>
			{parts.map((part, index) =>
				isFixed(part) ? (
					// biome-ignore lint/suspicious/noArrayIndexKey: 一句话里的各段，顺序固定
					<Fragment key={index}>{part.fixed}</Fragment>
				) : (
					<UntrustedText
						// biome-ignore lint/suspicious/noArrayIndexKey: 同上
						key={index}
						text={part.untrusted}
						mode={part.mode}
						jsonString={part.jsonString}
					/>
				),
			)}
		</>
	);
}

/** 成员写的一个字段（场景名、显示名称、说明……）：单行还是多行按字段表（`lib/member-fields`），调用处不写 `mode`。 */
export function MemberText({ field, text }: { field: MemberField; text: string }) {
	return <UntrustedText text={text} mode={MEMBER_FIELD[field]} />;
}
