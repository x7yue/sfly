// 助手的话的解析预算（#769）的 Web Worker：用和页面同一套解析（react-markdown 加 remark-gfm、同样的脚注选项）把文字解析并渲染成 HTML 字符串，
// 只为量时间、看会不会出错；页面在主线程不拿它的结果（见 `markdown-budget.ts`）。超过预算页面直接把这个 Worker 结束掉，卡住的只是它。
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { FOOTNOTES } from "./markdown-footnotes";

export type BudgetRequest = { id: number; text: string };
export type BudgetReply = { type: "ready" } | { type: "done"; id: number; ok: boolean };

self.onmessage = (event: MessageEvent<BudgetRequest>) => {
	const { id, text } = event.data;
	let ok = true;
	try {
		renderToStaticMarkup(
			<ReactMarkdown remarkPlugins={[remarkGfm]} remarkRehypeOptions={FOOTNOTES}>
				{text}
			</ReactMarkdown>,
		);
	} catch {
		// 爆栈、解析出错：和超时一样，这一条按纯文字显示。
		ok = false;
	}
	self.postMessage({ type: "done", id, ok } satisfies BudgetReply);
};
self.postMessage({ type: "ready" } satisfies BudgetReply);
