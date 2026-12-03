import type { SessionEventBody } from "@sfly/schema";
import { seedSession } from "../../server/test/support/sessions.js";
import { expect, test } from "./fixtures";
import { MESSAGE_IDS } from "./session-timeline-support";

// 助手的话的解析预算（#769）：病态的 Markdown 在时限内退回纯文字，正常的长 Markdown 照常渲染。

type ControlPlane = { database: { url: string } };

// 三条助手的话：嵌套交替的强调、脚注里连写的 `>`、正常的长 Markdown。
async function seedLongMessages(controlPlane: ControlPlane): Promise<string> {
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
	return await seedSession(controlPlane.database.url, {
		title: "解析预算",
		status: "idle",
		events,
		at: new Date("2026-01-01T00:00:00Z"),
	});
}

test("解析预算（#769）：解析还在等 Worker 的时候，输入框能打字、读回值", async ({
	page,
	controlPlane,
}) => {
	const id = await seedLongMessages(controlPlane);
	// 扣住发给 Worker 的消息：页面确实在等 Worker 的结论时（`data-pending`）才打字，打完读回值，再放行。
	// 只等消息数量对上不能证明输入发生在等待期间（三条可能已经量完）。
	// 这个测试只断言输入和读回：扣住的这段也在消耗页面对每条的解析预算（从发出消息起算），放行时三条的结论
	// （timeout / ok）不由这个测试判，最终渲染见下一个测试。
	await page.addInitScript(() => {
		const hold = window as unknown as {
			__hold: boolean;
			__held: Array<() => void>;
			__releaseWorkers: () => void;
		};
		hold.__hold = true;
		hold.__held = [];
		const RealWorker = window.Worker;
		window.Worker = class extends RealWorker {
			constructor(url: string | URL, options?: WorkerOptions) {
				super(url, options);
				const post = this.postMessage.bind(this) as (...args: unknown[]) => void;
				this.postMessage = ((...args: unknown[]) => {
					if (hold.__hold) hold.__held.push(() => post(...args));
					else post(...args);
				}) as Worker["postMessage"];
			}
		};
		hold.__releaseWorkers = () => {
			hold.__hold = false;
			for (const send of hold.__held.splice(0)) send();
		};
	});
	await page.goto(`/sessions/${id}`);
	const messages = page.getByTestId("assistant-message");
	await expect(messages).toHaveCount(3);
	// 三条都在等 Worker（还没有任何结论）：这时输入。
	const waiting = page.locator("[data-pending]");
	await expect(waiting).toHaveCount(3);
	const typing = Date.now();
	const composer = page.getByRole("textbox", { name: "接着说" });
	await composer.fill("解析期间照样能打字");
	await expect(composer).toHaveValue("解析期间照样能打字");
	// 读回值之后仍在等：输入确实发生在等待期间。
	await expect(waiting).toHaveCount(3);
	expect(Date.now() - typing, "解析期间打字").toBeLessThan(10_000);
	await page.evaluate(() =>
		(window as unknown as { __releaseWorkers: () => void }).__releaseWorkers(),
	);
});

test("解析预算（#769）：嵌套交替的强调在限定时间内离开等待；脚注里连写的 `>`（解析是平方级）最终退回纯文字；正常的长 Markdown 照常渲染；主线程没有长时间卡住", async ({
	page,
	controlPlane,
}) => {
	const id = await seedLongMessages(controlPlane);
	// 主线程的长任务（超过 50 毫秒的）：解析期间页面有没有被冻住。
	await page.addInitScript(() => {
		const tasks: number[] = [];
		(window as unknown as { __longTasks: number[] }).__longTasks = tasks;
		new PerformanceObserver((list) => {
			for (const entry of list.getEntries()) tasks.push(Math.round(entry.duration));
		}).observe({ entryTypes: ["longtask"] });
	});
	await page.goto(`/sessions/${id}`);
	const messages = page.getByTestId("assistant-message");
	await expect(messages).toHaveCount(3);
	// 第一条（嵌套强调）：限定时间内离开等待（`data-pending`）。现在的解析它是线性的，量得过就排版成段落，不必人为强制退回纯文字；
	// 量不过（慢机器）退回纯文字也行。两种都只是「不再在等」，不是最终状态里夹着等待占位。
	await expect(messages.nth(0).locator("[data-pending]")).toHaveCount(0, { timeout: 20_000 });
	await expect(messages.nth(0).locator('p, [data-fallback="plain"]').first()).toBeVisible();
	// 第二条（脚注里连写的 `>`）：最终是预算这一道拦下的纯文字（`timeout` 或 Worker 里 `error`），不是等待、
	// 也不是行首检查（`static`）；等待占位已经离开。
	const footnote = messages.nth(1).locator('[data-fallback="plain"]');
	await expect(footnote).toBeVisible();
	await expect(footnote).toHaveAttribute("data-reason", /^(timeout|error)$/, { timeout: 20_000 });
	await expect(footnote).not.toHaveAttribute("data-pending", "true");
	await expect(messages.nth(1)).toContainText("最里面");
	// 正常的长 Markdown：排版出表格和列表，没有退回纯文字。
	await expect(messages.nth(2).locator("table").first()).toBeVisible({ timeout: 15_000 });
	await expect(messages.nth(2).locator("[data-fallback=plain]")).toHaveCount(0);
	await expect(messages.nth(2).locator("li").first()).toBeVisible();
	// 主线程最长的一次长任务远小于病态写法直接在主线程解析的时间（几秒到崩溃）：2 秒只作上限，不作断言区间。
	const longest = await page.evaluate(() =>
		Math.max(0, ...(window as unknown as { __longTasks: number[] }).__longTasks),
	);
	expect(longest, "主线程最长的长任务（毫秒）").toBeLessThan(2_000);
});
