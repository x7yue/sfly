// 助手的话的解析预算（#769）的 Web Worker：用和页面同一份解析流水线（`markdown-pipeline.ts`：remark-gfm、`rehypeWrapText`、脚注选项）把文字解析、转换并渲染成 HTML 字符串（不含页面的自定义组件），
// 只为量时间、看会不会出错；页面在主线程不拿它的结果（见 `markdown-budget.ts`）。超过预算页面直接把这个 Worker 结束掉，卡住的只是它。
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { REHYPE_PLUGINS, REMARK_PLUGINS, REMARK_REHYPE_OPTIONS } from "./markdown-pipeline";

export type BudgetRequest = { id: number; text: string };
export type BudgetReply = { type: "ready" } | { type: "done"; id: number; ok: boolean };

const render = (text: string) =>
	renderToStaticMarkup(
		<ReactMarkdown
			remarkPlugins={REMARK_PLUGINS}
			rehypePlugins={REHYPE_PLUGINS}
			remarkRehypeOptions={REMARK_REHYPE_OPTIONS}
		>
			{text}
		</ReactMarkdown>,
	);

// 预热：刚起来的 Worker 第一次解析要编译、优化一遍，CPU 紧的时候这一遍比解析本身还久，会让一条正常的长文字超过预算。
// 报告「ready」之前先用一小段带列表、表格、强调、脚注的文字走一遍；预算从发出文字起算，不含这一段。
try {
	render(
		"# 标题\n\n- 一\n- *二* **三** `四` [五](https://example.com)\n\n| 列 | 值 |\n|---|---|\n| a | 1 |\n\n脚注[^1]\n\n[^1]: 说明",
	);
} catch {
	// 预热出错不影响：后面每一条自己的结论照常给。
}

self.onmessage = (event: MessageEvent<BudgetRequest>) => {
	const { id, text } = event.data;
	let ok = true;
	try {
		render(text);
	} catch {
		// 爆栈、解析出错：和超时一样，这一条按纯文字显示。
		ok = false;
	}
	self.postMessage({ type: "done", id, ok } satisfies BudgetReply);
};
self.postMessage({ type: "ready" } satisfies BudgetReply);
