// 运行通知（#232、#446）：失败原因、出错位置（含 secret 打码、截断、重试后取最后一次），
// 以及运行结束时不读关注项（#446）。
// 触发条件和卡片内容在 feishu-run-notification.test.ts；投递、出错处理和设置里的提醒在
// feishu-run-notification-delivery.test.ts（#1026）。
import { errorHeadline } from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveRunFocus } from "../src/focus/run-focus.js";
import { eventually } from "./support/eventually.js";
import type { Card } from "./support/feishu-run-notification-harness.js";
import {
	agent,
	api,
	cards,
	closeRunNotification,
	cp,
	echo,
	failureOf,
	feishu,
	fieldOf,
	flow,
	MASK,
	onlyCard,
	runFailing,
	SECRET,
	scenario,
	single,
	start,
	status,
	textOf,
	viewError,
} from "./support/feishu-run-notification-harness.js";
import { benchDocument, publishBench, putFocusItemsOk } from "./support/focus-items.js";

// 运行通知不再读关注项（#446）：把 resolveRunFocus 换成对真实实现包一层的 vi.fn，数它被调用了几次。
// 控制面里所有调用 resolveRunFocus 的地方（关注项接口、控制台）读到的都是这一份，真实实现照常执行。
vi.mock("../src/focus/run-focus.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/focus/run-focus.js")>();
	return { ...actual, resolveRunFocus: vi.fn(actual.resolveRunFocus) };
});

// 读第一个失败节点的失败原因出错时，运行照常结束（#533 审查）：把 readNodeError 换成对真实实现包一层的 vi.fn，
// 个别用例让它抛错。控制面里读运行的其他地方不用它。
vi.mock("../src/runs/run-read.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/runs/run-read.js")>();
	return { ...actual, readNodeError: vi.fn(actual.readNodeError) };
});

describe("运行通知", () => {
	beforeEach(() => start());
	afterEach(closeRunNotification);

	describe("失败原因", () => {
		it.each<[string, string, string]>([
			["一行文字", "boom", "boom"],
			[
				"错误信息有堆栈（空行之后）时只取第一行",
				'ValueError: 余额不足\n\nTraceback (most recent call last):\n  File "pay.py", line 3, in run\nValueError: 余额不足',
				"ValueError: 余额不足",
			],
			[
				"第一行以冒号结尾时接上下一行，行首的异常模块路径去掉",
				"sfly_std.assert_.AssertionFailed: 2 条断言不通过：\n第 1 条：响应码不是 200\n第 2 条：…",
				"AssertionFailed: 2 条断言不通过：第 1 条：响应码不是 200",
			],
			["前面有空行时取第一行有内容的", "\n\n  下单失败  \n库存不足", "下单失败"],
		])("卡片上的失败原因和监控页头同一个 errorHeadline，不是整段错误信息：%s", async (_, message, expected) => {
			const id = await scenario(single());
			const runId = await runFailing(id, { message });

			const card = await onlyCard();
			// 期望值取自运行视图里这个节点的 error.message，按同一个函数算，不在测试里再写一遍规则。
			const view = await viewError(runId, "a");
			expect(view?.message).toBe(message);
			expect(fieldOf(card, "失败原因")).toBe(errorHeadline(view?.message));
			expect(fieldOf(card, "失败原因")).toBe(expected);
		});

		it("错误信息里有 secret 参数的值时卡片里是掩码，不是原值", async () => {
			const document = single();
			document.nodes[0] = {
				id: "entry",
				kind: "entry",
				params: [{ name: "token", type: "string", secret: true }],
			};
			const id = await scenario(document);
			const runId = await runFailing(
				id,
				{ message: `auth failed for ${SECRET}\n\nTraceback: ${SECRET}` },
				{ token: SECRET },
			);

			const card = await onlyCard();
			expect(fieldOf(card, "失败原因")).toBe(`auth failed for ${MASK}`);
			expect(fieldOf(card, "失败原因")).toBe(errorHeadline((await viewError(runId, "a"))?.message));
			// 整个请求体里（标题、各段文字、链接）都没有原值。
			expect(feishu.requests[0]?.body).not.toContain(SECRET);
		});

		it("错误信息的第一行超过 300 个字符时截断，末尾加「…」", async () => {
			const id = await scenario(single());
			const runId = await runFailing(id, { message: `${"错".repeat(301)}\n第二行` });

			const reason = fieldOf(await onlyCard(), "失败原因");
			expect(reason).toBe(`${"错".repeat(300)}…`);
			// 截的是卡片上的这一行，运行视图里的错误信息原样保留。
			expect((await viewError(runId, "a"))?.message).toBe(`${"错".repeat(301)}\n第二行`);
		});

		it("恰好 300 个字符不截断；字符数按 Unicode 字符算，一个字符不会被截成两半", async () => {
			const exactly = await scenario(single(), {}, "恰好 300");
			await runFailing(exactly, { message: "好".repeat(300) });
			await eventually(() => expect(feishu.requests).toHaveLength(1));
			expect(fieldOf(cards()[0] as Card, "失败原因")).toBe("好".repeat(300));

			// 「𠮷」在 UTF-16 里占两个码元：按码元数截会把最后一个字符截成两半。
			const astral = await scenario(single(), {}, "补充平面字符");
			await runFailing(astral, { message: "𠮷".repeat(301) });
			await eventually(() => expect(feishu.requests).toHaveLength(2));
			const reason = fieldOf(cards()[1] as Card, "失败原因");
			expect(reason).toBe(`${"𠮷".repeat(300)}…`);
			expect([...(reason ?? "")]).toHaveLength(301);
		});

		it("没有错误信息时只有失败的节点，没有「失败原因」那一行", async () => {
			const id = await scenario(single());
			await runFailing(id, { message: "" });

			const card = await onlyCard();
			expect(failureOf(card)?.content).toBe("**失败的节点**：主链：a");
			expect(textOf(card)).not.toContain("失败原因");
		});

		it("节点重试过：失败原因是最后一次失败的尝试的，不是第一次的", async () => {
			const id = await scenario(flow([echo("a", { retries: 1 })]));
			const runId = await api.triggerOk(id);
			await agent.fail(await agent.nextAssign(), "第一次尝试的原因");
			await agent.fail(await agent.nextAssign(), "第二次尝试的原因");
			await status(runId, "failed");

			const card = await onlyCard();
			expect(fieldOf(card, "失败原因")).toBe("第二次尝试的原因");
			expect(textOf(card)).not.toContain("第一次尝试的原因");
		});
	});

	describe("出错位置", () => {
		it("节点失败带出错位置：「失败原因」的下一行写「出错位置」，和运行视图里的 error.location 一致", async () => {
			const id = await scenario(single());
			const runId = await runFailing(id, { message: "boom", location: "stub.echo 第 12 行" });

			const card = await onlyCard();
			expect(failureOf(card)?.content).toBe(
				["**失败的节点**：主链：a", "**失败原因**：boom", "**出错位置**：stub.echo 第 12 行"].join(
					"\n",
				),
			);
			expect(fieldOf(card, "出错位置")).toBe((await viewError(runId, "a"))?.location);
		});

		it("没有出错位置时这一行不出现", async () => {
			const id = await scenario(single());
			await runFailing(id, { message: "boom" });

			const card = await onlyCard();
			expect(failureOf(card)?.content).toBe("**失败的节点**：主链：a\n**失败原因**：boom");
			expect(textOf(card)).not.toContain("出错位置");
		});

		it("没有错误信息但有出错位置：写节点和出错位置，没有「失败原因」那一行", async () => {
			const id = await scenario(single());
			await runFailing(id, { message: "", location: "stub.echo 第 7 行" });

			expect(failureOf(await onlyCard())?.content).toBe(
				"**失败的节点**：主链：a\n**出错位置**：stub.echo 第 7 行",
			);
		});

		it("出错位置里有 secret 参数的值时同样是掩码", async () => {
			const document = single();
			document.nodes[0] = {
				id: "entry",
				kind: "entry",
				params: [{ name: "token", type: "string", secret: true }],
			};
			const id = await scenario(document);
			await runFailing(
				id,
				{ message: "boom", location: `login.py 第 3 行 token=${SECRET}` },
				{ token: SECRET },
			);

			const card = await onlyCard();
			expect(fieldOf(card, "出错位置")).toBe(`login.py 第 3 行 token=${MASK}`);
			expect(feishu.requests[0]?.body).not.toContain(SECRET);
		});
	});

	describe("运行结束时不读关注项", () => {
		it("场景设了关注项也不读：卡片照常发出，resolveRunFocus 一次都没被调用，卡片里没有关注项", async () => {
			await publishBench(cp);
			const id = await scenario(benchDocument());
			const view = await putFocusItemsOk(api, id, [
				{ node_id: "load", chart: "TPS", title: "吞吐" },
				{ node_id: "probe", chart: "level" },
			]);
			expect(view.focus_items).toHaveLength(2);
			const runFocus = vi.mocked(resolveRunFocus);
			runFocus.mockClear();

			const runId = await api.triggerOk(id);
			const load = await agent.nextAssign();
			agent.metrics(load, [["tps", Date.UTC(2026, 0, 1) / 1000 + 1, 500]]);
			await agent.sync();
			await agent.fail(load, "boom");
			await status(runId, "failed");

			const card = await onlyCard();
			expect(card.card.header.subtitle?.content).toBe("运行失败");
			expect(failureOf(card)?.content).toBe("**失败的节点**：主链：load\n**失败原因**：boom");
			expect(card.card.body.elements.map((e) => e.tag)).toEqual(["markdown", "markdown", "button"]);
			expect(textOf(card)).not.toContain("关注项");
			expect(textOf(card)).not.toContain("吞吐");
			expect(runFocus).not.toHaveBeenCalled();

			// 对照：这个替身确实接在控制面用的那个模块上，读关注项的接口一调用，它就记一次。
			const read = await api.get(`/runs/${runId}/focus`);
			expect(read.status, await read.clone().text()).toBe(200);
			expect(runFocus).toHaveBeenCalledTimes(1);
		});
	});
});
