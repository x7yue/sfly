import { cn } from "#/lib/cn";

/**
 * 代码块（SPEC 5.7）：底 sunk · r-md 10 · 边 border · 内边距 12 · mono 13/21 · 不自动换行横向裁切（高 = 行数×21 + 24）。
 * 语法着色复用状态 token（≥ 4.5 on sunk）：键 running · 字符串 ok · 数字 warn · 注释 fg-3 · 标点 fg-2。
 * 颜色写在 `text-(--running)` 这种 CSS 变量写法里：状态色文字类只允许出现在 components/status.tsx。
 */
export type CodeTokenKind = "plain" | "key" | "string" | "number" | "comment" | "punct";
export interface CodeToken {
	kind: CodeTokenKind;
	text: string;
}

export const CODE_LINE_HEIGHT_PX = 21;
export const CODE_PADDING_PX = 12;

export function codeBlockHeight(lines: number): number {
	return Math.max(1, lines) * CODE_LINE_HEIGHT_PX + CODE_PADDING_PX * 2;
}

const PUNCT = /^[{}[\],:]+/;
const STRING = /^(?:"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?)/;
const NUMBER = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/;
const IDENT = /^[A-Za-z_$][\w$]*/;
const WHITESPACE = /^\s+/;

/** 单行 JSON 风格的着色：注释 / 字符串 / 数字 / 键 / 标点 / 其余原样。纯函数，测试直接断言。 */
export function tokenizeCodeLine(line: string): CodeToken[] {
	const out: CodeToken[] = [];
	let rest = line;
	const push = (kind: CodeTokenKind, text: string) => {
		const last = out[out.length - 1];
		if (last && last.kind === kind) last.text += text;
		else out.push({ kind, text });
	};
	while (rest.length > 0) {
		if (rest.startsWith("//") || rest.startsWith("#")) {
			out.push({ kind: "comment", text: rest });
			break;
		}
		const ws = WHITESPACE.exec(rest);
		if (ws?.[0]) {
			push("plain", ws[0]);
			rest = rest.slice(ws[0].length);
			continue;
		}
		const str = STRING.exec(rest);
		if (str?.[0]) {
			push("string", str[0]);
			rest = rest.slice(str[0].length);
			continue;
		}
		const num = NUMBER.exec(rest);
		if (
			num?.[0] &&
			(out.length === 0 || !/^[A-Za-z_$][\w$-]*$/.test(out[out.length - 1]?.text.trim() ?? ""))
		) {
			push("number", num[0]);
			rest = rest.slice(num[0].length);
			continue;
		}
		const punct = PUNCT.exec(rest);
		if (punct) {
			push("punct", punct[0]);
			rest = rest.slice(punct[0].length);
			continue;
		}
		const ident = IDENT.exec(rest);
		if (ident) {
			const after = rest.slice(ident[0].length).trimStart();
			push(after.startsWith(":") ? "key" : "plain", ident[0] ?? "");
			rest = rest.slice(ident[0].length);
			continue;
		}
		push("plain", rest[0] as string);
		rest = rest.slice(1);
	}
	return out;
}

const KIND_CLASS: Record<CodeTokenKind, string> = {
	plain: "",
	key: "text-(--running)",
	string: "text-(--ok)",
	number: "text-(--warn)",
	comment: "text-fg-3",
	punct: "text-fg-2",
};

export function CodeBlock({ code, className }: { code: string; className?: string }) {
	const lines = code.replace(/\n$/, "").split("\n");
	return (
		<pre
			data-slot="code-block"
			className={cn(
				"m-0 overflow-x-auto rounded-md border border-border bg-sunk p-3 font-mono text-mono text-fg-1",
				className,
			)}
			style={{ height: `${codeBlockHeight(lines.length)}px` }}
		>
			<code className="block whitespace-pre">
				{lines.map((line, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: 代码行没有标识
					<span key={i} className="block">
						{tokenizeCodeLine(line).map((tok, j) =>
							tok.kind === "plain" ? (
								// biome-ignore lint/suspicious/noArrayIndexKey: token 没有标识
								<span key={j}>{tok.text}</span>
							) : (
								// biome-ignore lint/suspicious/noArrayIndexKey: token 没有标识
								<span key={j} data-token={tok.kind} className={KIND_CLASS[tok.kind]}>
									{tok.text}
								</span>
							),
						)}
					</span>
				))}
			</code>
		</pre>
	);
}
