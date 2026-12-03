// 助手的话（Markdown）的解析流水线（#769）：页面（`AssistantMarkdown.tsx`）和解析预算的 Web Worker（`markdown-budget.worker.tsx`）用同一份——
// remark 插件、rehype 插件（`rehypeWrapText`：文字节点换成 span、树深度超过上限就抛）、脚注选项。预算量的就是页面实际要做的解析和转换；
// 之后 React 把树渲染成 DOM 的时间（含自定义组件）不在其中：它随树的大小线性增长，树的深度由 {@link MAX_TREE_DEPTH} 拦住。

import remarkGfm from "remark-gfm";

/** 脚注的标题和「回到正文」的说明：默认是英文，页面是中文的。 */
export const REMARK_REHYPE_OPTIONS = {
	footnoteLabel: "脚注",
	footnoteBackLabel: (referenceIndex: number, rereferenceIndex: number) =>
		`回到正文第 ${referenceIndex + 1} 处${rereferenceIndex > 1 ? `（第 ${rereferenceIndex} 次引用）` : ""}`,
};

/** 解析出来的树比 {@link MAX_TREE_DEPTH} 还深（{@link rehypeWrapText} 抛的）：不去渲染它。 */
export class MarkdownTooDeepError extends Error {
	constructor() {
		super(`Markdown 的嵌套超过 ${MAX_TREE_DEPTH} 层`);
		this.name = "MarkdownTooDeepError";
	}
}

/** hast 树里的一个节点（只写这里用到的几项：不依赖 `@types/hast`）。 */
interface HastNode {
	type: string;
	value?: string;
	tagName?: string;
	properties?: Record<string, unknown>;
	children?: HastNode[];
}

/** 只有空格、制表符、换行的文字：表格和列表的元素之间的换行，react-markdown 自己会处理，不换成元素。 */
const ONLY_WHITESPACE = /^[ \t\n\r]*$/;

/**
 * 解析出来的树最深允许多少层（根是第 0 层）：正常的话列表嵌三五层、引用两三层，十来层；复审 #762 量到的几千层、一千多层会让浏览器崩。
 * 一层 `ul` 加一层 `li` 算两层，所以 64 层够嵌三十层的列表。
 */
export const MAX_TREE_DEPTH = 64;

/**
 * rehype 插件：把树里**所有**文字节点——包括 `raw`（react-markdown 不开 `rehype-raw` 时会把块级和行内的 HTML 当文字显示）——换成
 * `span` 元素，里面是那段文字；`span` 组件统一把它交给 `UntrustedText`。代码块（`pre` 里面）的文字不动，由 `pre` 自己显示。
 * 只有空白的文字不动。不递归（用栈）：树很深也不会爆栈。
 *
 * **同一趟遍历里量树的深度**：超过 {@link MAX_TREE_DEPTH} 抛 {@link MarkdownTooDeepError}（`AssistantMarkdown` 的错误边界接住，退回纯文字），
 * 不论这么深的树是怎么写出来的（行首的引用、脚注定义里的引用、别的什么），深的 DOM 一个都到不了浏览器。
 */
export function rehypeWrapText() {
	return (tree: HastNode) => {
		const stack: [node: HastNode, inPre: boolean, depth: number][] = [[tree, false, 0]];
		for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
			const [node, inPre, depth] = top;
			const children = node.children;
			if (!children) continue;
			const insidePre = inPre || (node.type === "element" && node.tagName === "pre");
			for (let i = 0; i < children.length; i += 1) {
				const child = children[i] as HastNode;
				if (child.type === "text" || child.type === "raw") {
					const value = child.value ?? "";
					if (insidePre || ONLY_WHITESPACE.test(value)) continue;
					children[i] = {
						type: "element",
						tagName: "span",
						properties: {},
						children: [{ type: "text", value }],
					};
				} else if (child.children) {
					if (depth + 1 > MAX_TREE_DEPTH) throw new MarkdownTooDeepError();
					stack.push([child, insidePre, depth + 1]);
				}
			}
		}
	};
}

export const REMARK_PLUGINS = [remarkGfm];
export const REHYPE_PLUGINS = [rehypeWrapText];
