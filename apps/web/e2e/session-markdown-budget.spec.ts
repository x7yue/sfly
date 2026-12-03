import type { SessionEventBody } from "@sfly/schema";
import { seedSession } from "../../server/test/support/sessions.js";
import { expect, test } from "./fixtures";
import { MESSAGE_IDS } from "./session-timeline-support";

// 助手的话的解析预算（#769）：病态的 Markdown 在时限内退回纯文字，正常的长 Markdown 照常渲染。

test("解析预算（#769）：嵌套交替的强调、脚注里连写的 `>`（解析是平方级）在时限内退回纯文字；正常的长 Markdown 照常渲染", async ({
	page,
	controlPlane,
}) => {
	const usage = { input: 1, output: 1, cache_read: 0, cache_write: 0 };
	// 修之前：4000 层（28 KB）的强调 3.4 秒（现在的 react-markdown 解析它是线性的，几十毫秒，所以这一条只断言页面不被它卡住、不断言退回纯文字）、10 万个 `>`（脚注里）3.8 秒；两条都比 `AssistantMarkdown.tsx` 里行首和括号的静态检查认得出的写法更隐蔽。
	const slow = [`${"*a **a ".repeat(4000)}`, `正文[^a]\n\n[^a]: ${">".repeat(100_000)} 最里面`];
	// 正常的长 Markdown：约 9 KB（字符数），一百个小节（CPU 限成 1 核时 60 KB 要 1.5 秒、正好在预算上，测试要稳就取小一点；超过 4000 个字符的门槛就够了），有列表、行内代码、表格，渲染出来要有结构（不是纯文字）。
	const section = (i: number) =>
		`## 第 ${i} 节\n\n这一节说明 \`item_${i}\` 的行为，**加粗**和*强调*。\n\n- 一\n- 二\n\n| 列 | 值 |\n|---|---|\n| a | ${i} |\n\n`;
	const normal = Array.from({ length: 100 }, (_, i) => section(i)).join("");
	expect(normal.length).toBeGreaterThan(6_000);
	const events: SessionEventBody[] = [
		{
			type: "user_message",
			message_id: MESSAGE_IDS.first,
			text: "说话",
			steer: false,
			author: "alice",
			author_user_id: null,
		},
		{ type: "turn_started", turn: 1 },
		...[...slow, normal].map(
			(text): SessionEventBody => ({ type: "assistant_message", text, usage }),
		),
		{ type: "turn_end", turn: 1, outcome: "completed", reason: "", duration_ms: 1000 },
	];
	const start = Date.now();
	const id = await seedSession(controlPlane.database.url, {
		title: "解析预算",
		status: "idle",
		events,
		at: new Date("2026-01-01T00:00:00Z"),
	});
	await page.goto(`/sessions/${id}`);
	const messages = page.getByTestId("assistant-message");
	await expect(messages).toHaveCount(3);
	// 嵌套强调那条：只要求页面没被它卡住（下面的断言能在时限内做完）；脚注里连写的 `>` 那条必须退回纯文字。
	await expect(messages.nth(0)).toContainText("a");
	// 最终的回退状态：纯文字且不再是「还在量」（`data-pending`）。
	await expect(
		messages.nth(1).locator('[data-fallback="plain"]:not([data-pending])'),
	).toBeVisible();
	// 页面没被卡住：这时还能操作（输入框可点）。
	await expect(page.getByRole("textbox", { name: "接着说" })).toBeEnabled();
	await expect(messages.nth(2).locator("table").first()).toBeVisible({ timeout: 15_000 });
	await expect(messages.nth(2).locator("[data-fallback=plain]")).toHaveCount(0);
	await expect(messages.nth(2).locator("li").first()).toBeVisible();
	// 两条病态的各自最多一个预算（1500 毫秒）加开销，整页十几秒内能用（耗时只作上限）。
	expect(Date.now() - start).toBeLessThan(30_000);
});
