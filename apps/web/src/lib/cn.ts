import { createCn } from "cn/config";

/**
 * 合并 Tailwind 类名（替代 clsx + tailwind-merge）。
 *
 * `cn` 包默认的字号表是 Tailwind 自带的旧字号名，不认识设计体系的十档字号
 * （docs/design/iris/M4-spec/SPEC.md 的 3.2）：`text-meta text-foreground` 会把 `text-meta` 当成文字颜色、
 * 和后面的 `text-foreground` 合并掉，字号整条丢失。这里把十档字号加进主题的 `text` 刻度，标题字距
 * 加进 `tracking` 刻度，`cn` 才会按字号、字距来合并：`text-caption text-meta` 留后者，`text-meta text-foreground` 两个都留。
 * 档位名单由 `src/lib/cn.test.ts` 对照 `app.css` 的 `--text-*` 守住，改名或加档要同步改这里。
 */
export const cn = createCn({
	extend: {
		theme: {
			text: [
				"caption",
				"meta",
				"mono",
				"mono-sm",
				"body",
				"body-strong",
				"lead",
				"section",
				"title",
				"hero",
			],
			tracking: ["title"],
		},
	},
});
