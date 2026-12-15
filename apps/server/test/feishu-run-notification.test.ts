// 运行通知（#232、#446，ADR 0020、docs/SEMANTICS.md §6）：什么时候发（触发条件）和卡片上写什么
// （标题、副标题、颜色、场景/运行编号/触发人、第一个失败的节点及其所在的链）。
// 失败原因、出错位置在 feishu-run-notification-reasons.test.ts；投递、出错处理和设置里的提醒在
// feishu-run-notification-delivery.test.ts（#1026）。
import { runsApi, runViewFailures } from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chainOf, orchestration, spawn } from "./support/chains.js";
import { eventually } from "./support/eventually.js";
import { ErrorKind } from "./support/fake-agent.js";
import type { Ending, Trigger } from "./support/feishu-run-notification-harness.js";
import {
	agent,
	api,
	cards,
	clock,
	closeRunNotification,
	cp,
	echo,
	facts,
	failureOf,
	feishu,
	fieldOf,
	flow,
	notification,
	onlyCard,
	PUBLIC_URL,
	rendered,
	runEnding,
	scenario,
	single,
	start,
	status,
	TOKEN,
	textOf,
} from "./support/feishu-run-notification-harness.js";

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

	describe("触发条件", () => {
		it.each<[Trigger, Ending, "发" | "不发"]>([
			["failed", "success", "不发"],
			["failed", "failed", "发"],
			["failed", "cancelled", "不发"],
			["failed_or_cancelled", "success", "不发"],
			["failed_or_cancelled", "failed", "发"],
			["failed_or_cancelled", "cancelled", "发"],
		])("%s：运行%s时%s（成功的运行从不发运行通知）", async (trigger, ending, verdict) => {
			const id = await scenario(single(), { trigger });
			const runId = await runEnding(id, ending);

			if (verdict === "发") {
				await eventually(() => expect(feishu.requests).toHaveLength(1));
				await eventually(async () =>
					expect((await api.run(runId)).run_notification).toMatchObject({
						status: "delivered",
						bot: "ops",
					}),
				);
			} else {
				// 运行结束的事务里就决定了发不发：结束之后运行详情里没有运行通知，飞书那边什么也没收到。
				expect((await api.run(runId)).run_notification).toBeNull();
				expect(feishu.requests).toHaveLength(0);
			}
		});

		it("没有选机器人（默认）时不发，任何结果都不发", async () => {
			const id = await api.orchestrationWith(single(), "没开");
			const failed = await runEnding(id, "failed");
			expect((await api.run(failed)).run_notification).toBeNull();
			const cancelled = await runEnding(id, "cancelled");
			expect((await api.run(cancelled)).run_notification).toBeNull();
			const succeeded = await runEnding(id, "success");
			expect((await api.run(succeeded)).run_notification).toBeNull();
			expect(feishu.requests).toHaveLength(0);
		});

		it("读的是运行结束时场景当前的设置：运行中改了设置，按新设置发", async () => {
			// 运行开始时是「仅失败」，取消的运行不发；运行中改成「失败和取消」并换了标题，取消之后按新设置发。
			const id = await scenario(single(), { trigger: "failed", title: "旧标题" });
			const runId = await api.triggerOk(id);
			const a = await agent.nextAssign();
			await notification(id, { trigger: "failed_or_cancelled", title: "新标题" });
			await api.cancelOk(runId);
			await agent.nextCancel();
			await agent.cancelled(a);
			await status(runId, "cancelled");

			const card = await onlyCard();
			expect(card.card.header.title.content).toBe("新标题");
			expect(card.card.header.subtitle?.content).toBe("运行已取消");
		});

		it("运行中把机器人设成 null：按新设置不发，失败的运行也不发", async () => {
			const id = await scenario(single());
			const runId = await api.triggerOk(id);
			const a = await agent.nextAssign();
			await notification(id, { bot: null });
			await agent.fail(a, "boom");
			await status(runId, "failed");

			expect((await api.run(runId)).run_notification).toBeNull();
			expect(feishu.requests).toHaveLength(0);
		});
	});

	describe("卡片", () => {
		it("失败的运行：标题、副标题、颜色、附加说明、场景/运行编号/触发人、第一个失败的节点和失败原因、「查看运行」按钮", async () => {
			const id = await scenario(
				flow([echo("a"), echo("b")]),
				{ title: "【订单压测-A 环境】", note: "环境 A，负责人 <at id=ou_1></at>" },
				"订单压测",
			);
			const runId = await api.triggerOk(id);
			clock.advance(125_000);
			await agent.fail(await agent.nextAssign(), "boom");
			await status(runId, "failed");

			await eventually(() => expect(feishu.requests).toHaveLength(1));
			expect(feishu.requests[0]).toMatchObject({
				method: "POST",
				path: `/open-apis/bot/v2/hook/${TOKEN}`,
			});
			expect(cards()[0]).toEqual({
				msg_type: "interactive",
				card: {
					schema: "2.0",
					header: {
						title: { tag: "plain_text", content: "【订单压测-A 环境】" },
						subtitle: { tag: "plain_text", content: "运行失败" },
						template: "red",
					},
					body: {
						elements: [
							{ tag: "markdown", content: "环境 A，负责人 <at id=ou_1></at>" },
							{
								tag: "markdown",
								content: [
									"**场景**：订单压测",
									`**运行编号**：${runId.slice(0, 8)}`,
									"**触发人**：tester",
								].join("\n"),
							},
							{
								tag: "markdown",
								content: ["**失败的节点**：主链：a", "**失败原因**：boom"].join("\n"),
							},
							{
								tag: "button",
								text: { tag: "plain_text", content: "查看运行" },
								type: "primary",
								behaviors: [
									{ type: "open_url", default_url: `${PUBLIC_URL}/p/default/runs/${runId}` },
								],
							},
						],
					},
				},
			});
		});

		it.each<[string, Exclude<Ending, "success">, string, string]>([
			["失败", "failed", "red", "运行失败"],
			["取消", "cancelled", "grey", "运行已取消"],
		])("运行%s：颜色 %s，副标题「%s」；标题默认是场景名，没有附加说明时不出现；只有失败的运行有「失败的节点」一段", async (_, ending, color, subtitle) => {
			const id = await scenario(single(), { trigger: "failed_or_cancelled" }, "默认标题的场景");
			await runEnding(id, ending);

			const card = await onlyCard();
			expect(card.card.header).toEqual({
				title: { tag: "plain_text", content: "默认标题的场景" },
				subtitle: { tag: "plain_text", content: subtitle },
				template: color,
			});
			// 附加说明为空：第一个元素就是各个字段；取消的运行没有失败的节点，也就没有失败的那一段。
			expect(card.card.body.elements[0]).toBe(facts(card));
			expect(card.card.body.elements.map((e) => e.tag)).toEqual(
				ending === "failed" ? ["markdown", "markdown", "button"] : ["markdown", "button"],
			);
			expect(failureOf(card) !== undefined).toBe(ending === "failed");
			expect(textOf(card).includes("失败原因")).toBe(ending === "failed");
		});

		it("场景名、触发人、节点显示名称、失败原因、出错位置里有 Markdown 和卡片的标记：卡片上按原样显示，不被当成格式（#701）", async () => {
			const sceneName = "**订单** [压测](https://evil.example/x)";
			const nickname = "<font color=red>甲</font>~~乙~~";
			const nodeName = "`创建` <at id=ou_1></at>";
			const reason = '<at user_id="all">所有人</at> **余额不足** [详情](https://evil.example/y)';
			const location = "# pay.py:3 - `run` $x_y$";
			const id = await scenario(
				flow([echo("a", { display_name: nodeName })]),
				{ note: "附加说明里的 **标记** 照常生效" },
				sceneName,
			);
			const runId = await (async () => {
				const res = await api.trigger(id, {}, nickname);
				expect(res.status, await res.clone().text()).toBe(201);
				return ((await res.json()) as { id: string }).id;
			})();
			await agent.fail(await agent.nextAssign(), reason, ErrorKind.NODE_ERROR, undefined, location);
			await status(runId, "failed");

			const card = await onlyCard();
			const shown = rendered(textOf(card));
			// 卡片上看到的就是这几段原文。
			expect(shown).toContain(`**场景**：${sceneName}`);
			expect(shown).toContain(`**触发人**：${nickname}`);
			expect(fieldOf(card, "失败的节点")).toBe(`主链：${nodeName}（a）`);
			expect(fieldOf(card, "失败原因")).toBe(reason);
			expect(fieldOf(card, "出错位置")).toBe(location);
			// 请求体里这几段文字的标记都在实体里：没有链接、@、字体、代码、删除线的写法留给飞书去解释。
			const markdown = card.card.body.elements
				.slice(1) // 第一个元素是用户写的附加说明，照常是 Markdown
				.flatMap((e) => (e.tag === "markdown" ? [e.content ?? ""] : []))
				.join("\n");
			for (const raw of ["](", "<at", "<font", "`", "~~", "$x", "evil.example/"]) {
				expect(markdown, raw).not.toContain(raw);
			}
			expect(card.card.body.elements[0]).toEqual({
				tag: "markdown",
				content: "附加说明里的 **标记** 照常生效",
			});
		});

		it("卡片里没有关注项、预设、开始时间、耗时：这些信息由场景自己的节点用 ctx.notify 发", async () => {
			const id = await scenario(single());
			clock.advance(125_000);
			await runEnding(id, "failed");

			const card = await onlyCard();
			const text = `${card.card.header.title.content}\n${textOf(card)}`;
			for (const gone of ["关注项", "预设", "开始时间", "耗时", "2026-01-01"]) {
				expect(text, gone).not.toContain(gone);
			}
		});

		it("没有配置对外地址（SFLY_PUBLIC_URL）时不显示按钮", async () => {
			await agent.disconnect();
			await feishu.close();
			await cp.close();
			await start({});
			const id = await scenario(single());
			await runEnding(id, "failed");

			const elements = (await onlyCard()).card.body.elements;
			expect(elements.map((e) => e.tag)).toEqual(["markdown", "markdown"]);
		});

		it("附加说明在 JSON 里占的字节数超过 20 KB 时截断，其余字段不受影响", async () => {
			// 设置里附加说明最多 4000 个字符；控制字符在 JSON 里要转义成 6 个字节，刚好撑过飞书的上限。
			const id = await scenario(single(), { note: "\u0001".repeat(4000) });
			await runEnding(id, "failed");

			const card = await onlyCard();
			expect(Buffer.byteLength(feishu.requests[0]?.body ?? "", "utf8")).toBeLessThanOrEqual(
				20 * 1024,
			);
			const note = card.card.body.elements[0]?.content ?? "";
			expect(note.endsWith("…（已截断）")).toBe(true);
			expect(note.length).toBeLessThan(4000);
			expect(facts(card)).toBeDefined();
			expect(failureOf(card)?.content).toBe("**失败的节点**：主链：a\n**失败原因**：boom");
			expect(card.card.body.elements.map((e) => e.tag)).toEqual([
				"markdown",
				"markdown",
				"markdown",
				"button",
			]);
		});
	});

	describe("第一个失败的节点", () => {
		it("有多个失败的节点时只写第一个，不列清单、不写总数", async () => {
			const nodes = [
				echo("f0"),
				...Array.from({ length: 12 }, (_, i) => echo(`f${i + 1}`, { always: true })),
			];
			const id = await scenario(flow(nodes));
			const runId = await api.triggerOk(id);
			for (let i = 0; i < 13; i++) await agent.fail(await agent.nextAssign(), `原因 ${i}`);
			await status(runId, "failed");

			const card = await onlyCard();
			expect(failureOf(card)?.content).toBe("**失败的节点**：主链：f0\n**失败原因**：原因 0");
			const text = textOf(card);
			expect(text.match(/失败的节点/g)).toHaveLength(1);
			expect(text).not.toContain("共 13 个");
			expect(text).not.toContain("f1：");
			expect(text).not.toContain("- ");
			expect(text).not.toContain("原因 1");
		});

		it("和运行视图里的「第一个失败的节点」同一个：按失败的先后，不是链上排在前面的那个", async () => {
			// 主链的 m 和子流程的 s 同时派发，s 先失败、m 晚 5 秒失败；主链排在子流程前面，但第一个失败的是 s。
			const id = await scenario(
				orchestration(
					[
						[{ id: "entry", kind: "entry", params: [] }, spawn("go"), echo("m")],
						[{ id: "sub", kind: "subflow_entry", name: "压测", params: [] }, echo("s")],
					],
					[["go", "sub"]],
				),
			);
			const runId = await api.triggerOk(id);
			const assigned = [await agent.nextAssign(), await agent.nextAssign()];
			const task = (nodeId: string) => {
				const found = assigned.find((a) => a.nodeId === nodeId);
				if (!found) throw new Error(`没有派发节点 ${nodeId}`);
				return found;
			};
			await agent.fail(task("s"), "子流程里的节点先失败");
			clock.advance(5_000);
			await agent.fail(task("m"), "主链上的节点后失败");
			await status(runId, "failed");

			const view = runsApi.get.response.parse(await api.getJson(`/runs/${runId}`));
			const failures = runViewFailures(view.chains);
			expect(failures.map((f) => f.node.node_id)).toEqual(["s", "m"]);
			const instance = chainOf(await api.run(runId), "sub").id.slice(0, 8);

			const card = await onlyCard();
			expect(failureOf(card)?.content).toBe(
				[`**失败的节点**：子流程 压测 · ${instance}：s`, "**失败原因**：子流程里的节点先失败"].join(
					"\n",
				),
			);
			expect(textOf(card)).not.toContain("主链上的节点后失败");
		});

		it("第一个失败的节点带上所在的链：子流程写子流程名称和实例短 ID", async () => {
			const id = await scenario(
				orchestration(
					[
						[{ id: "entry", kind: "entry", params: [] }, spawn("go")],
						[{ id: "sub", kind: "subflow_entry", name: "压测", params: [] }, echo("b")],
					],
					[["go", "sub"]],
				),
			);
			const runId = await api.triggerOk(id);
			await agent.fail(await agent.nextAssign(), "boom");
			await status(runId, "failed");
			const instance = chainOf(await api.run(runId), "sub").id.slice(0, 8);

			const card = await onlyCard();
			expect(failureOf(card)?.content).toBe(
				`**失败的节点**：子流程 压测 · ${instance}：b\n**失败原因**：boom`,
			);
		});

		it.each<[string, Record<string, unknown>, string]>([
			[
				"有显示名称：写成「显示名称（节点 ID）」",
				{ display_name: "创建测试用户" },
				"创建测试用户（a）",
			],
			["没有显示名称：只写节点 ID", {}, "a"],
			["显示名称和节点 ID 相同：只写节点 ID", { display_name: "a" }, "a"],
		])("第一个失败的节点%s", async (_, extra, written) => {
			const id = await scenario(flow([echo("a", extra)]));
			await runEnding(id, "failed");

			expect(fieldOf(await onlyCard(), "失败的节点")).toBe(`主链：${written}`);
		});

		it("子流程里失败的节点也写显示名称；名称取自运行绑定的版本，运行中改了场景不影响", async () => {
			const document = (name: string) =>
				orchestration(
					[
						[{ id: "entry", kind: "entry", params: [] }, spawn("go")],
						[
							{ id: "sub", kind: "subflow_entry", name: "压测", params: [] },
							echo("b", { display_name: name }),
						],
					],
					[["go", "sub"]],
				);
			const id = await scenario(document("压测下单接口"));
			const runId = await api.triggerOk(id);
			await api.saveVersion(id, document("改过的名字"));
			await agent.fail(await agent.nextAssign(), "boom");
			await status(runId, "failed");
			const instance = chainOf(await api.run(runId), "sub").id.slice(0, 8);

			const card = await onlyCard();
			expect(fieldOf(card, "失败的节点")).toBe(`子流程 压测 · ${instance}：压测下单接口（b）`);
		});
	});
});
