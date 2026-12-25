import { useState } from "react";
import { writeClipboard } from "#/components/feedback/clipboard";
import { notify } from "#/components/feedback/notify";
import { cn } from "#/lib/cn";
import { MESSAGE } from "#/lib/copy";
import { Button } from "@/components/ui/button";
import { CheckIcon, CopyIcon } from "@/components/ui/icon";

/**
 * 代码块（全仓唯一实现，docs/DESIGN-SYSTEM.md §5 合并了 page.tsx 的重复实现）：底 --surface-inset · r-md 8 · 边 --border · 内边距 12/8（px-3 py-2）·
 * mono 13/20 · 不自动换行横向裁切（高 = 行数 × 20 + 16）。语法着色用状态 token（≥ 4.5 on surface-inset）：
 * 键 running · 字符串 ok · 数字 warn · 注释 muted-foreground · 标点 ink-subtle。
 * 颜色写在 `text-(--running)` 这种 CSS 变量写法里：状态色文字类只允许出现在 components/status.tsx。
 *
 * 右上角复制按钮复制原始 code（不含末尾换行）。`wrap` 只给给人读的文字用：
 * - `true`（```prompt 提示词）：自动换行、正文字体、不按代码着色、高度随内容；
 * - `"mono"`（一整行的安装命令）：保持等宽，放不下时按任意位置折行，不着色、不按行数定高；
 * 命令和代码保持不换行、按行数定高、横向滚动。
 */
export type CodeTokenKind = "plain" | "key" | "string" | "number" | "comment" | "punct";
export interface CodeToken {
	kind: CodeTokenKind;
	text: string;
}

export const CODE_LINE_HEIGHT_PX = 20;
export const CODE_PADDING_PX = 8;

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
		const at = line.length - rest.length;
		// 注释要在一行的开头或空白之后：`http://` 里的 `//` 和 URL 里的 `#片段` 不是注释。
		const beforeComment = line[at - 1];
		const startsComment =
			(beforeComment === undefined || /\s/.test(beforeComment)) &&
			(rest.startsWith("//") || rest.startsWith("#"));
		if (startsComment) {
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
		const before = line[at - 1];
		if (num?.[0] && (before === undefined || /[\s:,[{=]/.test(before))) {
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
	comment: "text-muted-foreground",
	punct: "text-ink-subtle",
};

export function CodeBlock({
	code,
	className,
	wrap = false,
}: {
	code: string;
	className?: string;
	/** `true` = 提示词（正文字体、按词折行）；`"mono"` = 一整行命令（等宽、任意处折行）。命与代码保持不换行。 */
	wrap?: boolean | "mono";
}) {
	const [copied, setCopied] = useState(false);
	const lines = code.replace(/\n$/, "").split("\n");
	return (
		<div
			data-slot="code-block"
			className={cn("relative rounded-md border border-border bg-surface-inset", className)}
		>
			<pre
				className={cn(
					"m-0 overflow-x-auto px-3 py-2 pr-12 text-left",
					wrap === "mono"
						? "font-mono text-mono whitespace-pre-wrap text-ink-subtle wrap-anywhere"
						: wrap
							? "font-sans text-body break-words whitespace-pre-wrap text-foreground"
							: "font-mono text-mono whitespace-pre text-foreground",
				)}
				style={wrap ? undefined : { height: `${codeBlockHeight(lines.length)}px` }}
			>
				{wrap === "mono" ? (
					<code className="block whitespace-pre-wrap wrap-anywhere">{lines.join("\n")}</code>
				) : wrap ? (
					<code className="block whitespace-pre-wrap">{lines.join("\n")}</code>
				) : (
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
				)}
			</pre>
			<Button
				variant="ghost"
				size="icon-sm"
				aria-label="复制"
				className="absolute top-2 right-2"
				onClick={() =>
					writeClipboard(code, () => {
						setCopied(true);
						notify.success(MESSAGE.copied);
						setTimeout(() => setCopied(false), 1500);
					})
				}
			>
				{copied ? <CheckIcon /> : <CopyIcon />}
			</Button>
		</div>
	);
}
