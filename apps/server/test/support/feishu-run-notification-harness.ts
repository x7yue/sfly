// 运行通知的三个测试文件共用的夹具（#1026）：常量、造场景的小工具、卡片结构的类型、
// 起控制面 + 假飞书 + 假 Agent 的 start 与 beforeEach/afterEach，以及等卡片、读卡片字段的小工具。
// 三个文件自己写 vi.mock（每个文件的模块图各一份），外层 describe 仍叫「运行通知」，fullName 不变。
import { feishuBotParts, messageText, named } from "@sfly/orchestration";
import { expect } from "vitest";
import { ApiClient } from "./api-client.js";
import { eventually } from "./eventually.js";
import { ErrorKind, FakeAgent } from "./fake-agent.js";
import { type FakeFeishu, startFakeFeishu } from "./fake-feishu.js";
import type { ManualClock } from "./manual-clock.js";
import { publishPackage } from "./package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./test-control-plane.js";

export const TOKEN = "tok-6c1f0d52-90a7-4e3b-8f44-2d7a1b9c0e35";
export const PUBLIC_URL = "https://sfly.example.com";
/** 明显的假值：入口参数里声明为 secret 的值。 */
export const SECRET = "s3cr3t-value-for-notify";
export const MASK = "******";

export type Node = Record<string, unknown> & { id: string };
export type Trigger = "failed" | "failed_or_cancelled";
export type Ending = "success" | "failed" | "cancelled";

/** 飞书把转义的实体 `&#编号;` 显示成对应的字符（#701）：还原之后才是卡片上看到的文字。 */
export const rendered = <T extends string | undefined>(text: T): T =>
	(text === undefined
		? undefined
		: text.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))) as T;

export const echo = (id: string, extra: Record<string, unknown> = {}): Node => ({
	id,
	kind: "package",
	package: "stub",
	node: "echo",
	inputs: {},
	...extra,
});

/** 入口 + 若干包节点串成的单链。 */
export function flow(nodes: Node[]) {
	const all: Node[] = [{ id: "entry", kind: "entry", params: [] }, ...nodes];
	return {
		default_agent: "agent-a",
		nodes: all,
		edges: all.slice(1).map((n, i) => ({ from: all[i]?.id, to: n.id, kind: "chain" })),
		packages: { stub: "1.0.0" },
	};
}

export interface Card {
	msg_type: string;
	card: {
		schema: string;
		header: {
			title: { tag: string; content: string };
			subtitle?: { tag: string; content: string };
			template: string;
		};
		body: { elements: Array<{ tag: string; content?: string } & Record<string, unknown>> };
	};
}

/**
 * 控制台按已知的机器人（`bot`）从原因、警告里拆出机器人名称（`feishuBotParts`，#714）：控制面写句子的模板改了、拆不出来时
 * 这里先红，不会悄悄退回整句。
 */
export function expectBotSplit(text: string | null | undefined, bot: string) {
	const parts = feishuBotParts(text ?? "", bot);
	expect(parts, `原因里拆不出机器人名称：${text}`).toHaveLength(3);
	expect(parts[1]).toEqual(named("feishu_bot.name", bot));
	expect(messageText(parts)).toBe(text);
}

export let cp: TestControlPlane;
export let clock: ManualClock;
export let api: ApiClient;
export let feishu: FakeFeishu;
export let agent: FakeAgent;

/** 默认配置了对外地址（SFLY_PUBLIC_URL）；没有配置的情况在「卡片」一组里另起控制面。 */
export async function start(
	options: Parameters<typeof startTestControlPlane>[0] = { publicHttpUrl: PUBLIC_URL },
) {
	cp = await startTestControlPlane(options);
	clock = cp.clock as ManualClock;
	api = new ApiClient(cp);
	feishu = await startFakeFeishu();
	await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
	await api.createFeishuBot("ops", feishu.webhookUrl(TOKEN));
	agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
}
/** 每个文件自己 beforeEach(start)、afterEach(closeRunNotification)。 */
export async function closeRunNotification(): Promise<void> {
	await agent.disconnect();
	await feishu.close();
	await cp.close();
}
export const notification = async (id: string, settings: Record<string, unknown>) => {
	const res = await api.patch(`/orchestrations/${id}`, { run_notification: settings });
	expect(res.status, await res.clone().text()).toBe(200);
};
/** 建一个场景并配好运行通知（默认发给 ops、仅失败）。 */
export const scenario = async (
	document: unknown,
	settings: Record<string, unknown> = {},
	name = "订单压测",
) => {
	const id = await api.orchestrationWith(document, name);
	await notification(id, { bot: "ops", ...settings });
	return id;
};
export const status = async (runId: string, expected: string) =>
	eventually(async () => expect((await api.run(runId)).status).toBe(expected));
export const cards = () => feishu.requests.map((r) => r.json as Card);
/** 等飞书收到了唯一的一张卡片并返回它。 */
export const onlyCard = async (): Promise<Card> => {
	await eventually(() => expect(feishu.requests).toHaveLength(1));
	return cards()[0] as Card;
};
export const facts = (card: Card) =>
	card.card.body.elements.find((e) => e.content?.includes("**场景**"));
/** 「失败的节点」那一段（没有失败的节点时没有这一段）。 */
export const failureOf = (card: Card) =>
	card.card.body.elements.find((e) => e.content?.startsWith("**失败的节点**"));
/** 卡片上除标题以外的全部文字（各元素的 markdown 正文，按钮写 button）。 */
export const textOf = (card: Card) =>
	card.card.body.elements.map((e) => e.content ?? e.tag).join("\n");
/**
 * 「失败的节点」那一段里某个标签后面的内容（卡片上显示出来的样子：转义的实体 `&#编号;` 还原成字符，#701）；
 * 没有这一行时为 undefined。
 */
export const fieldOf = (card: Card, label: string): string | undefined => {
	const prefix = `**${label}**：`;
	return rendered(
		failureOf(card)
			?.content?.split("\n")
			.find((line) => line.startsWith(prefix))
			?.slice(prefix.length),
	);
};

/**
 * 触发一次运行并让它以指定的结果结束（单个包节点 a）。返回时运行已经是这个状态，但通知是提交之后才由
 * 投递循环发出去的：要看飞书收到了什么，先等（`onlyCard`，或 `eventually` 等请求数到位）。
 */
export async function runEnding(id: string, ending: Ending): Promise<string> {
	const runId = await api.triggerOk(id);
	const a = await agent.nextAssign();
	if (ending === "success") await agent.succeed(a);
	if (ending === "failed") await agent.fail(a, "boom");
	if (ending === "cancelled") {
		await api.cancelOk(runId);
		await agent.nextCancel();
		await agent.cancelled(a);
	}
	await status(runId, ending);
	return runId;
}
/** 触发一次运行，让单个包节点 a 带着给定的错误信息和出错位置失败。 */
export async function runFailing(
	id: string,
	error: { message: string; location?: string },
	params: Record<string, unknown> = {},
): Promise<string> {
	const runId = await api.triggerOk(id, params);
	await agent.fail(
		await agent.nextAssign(),
		error.message,
		ErrorKind.NODE_ERROR,
		undefined,
		error.location,
	);
	await status(runId, "failed");
	return runId;
}
/** 运行视图里这个节点的错误（按 HTTP 契约解析后的 `error`）。 */
export const viewError = async (runId: string, nodeId: string) =>
	(await api.run(runId)).chains.flatMap((c) => c.nodes).find((n) => n.node_id === nodeId)?.error ??
	null;
export const single = () => flow([echo("a")]);
