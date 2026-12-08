/**
 * 运行通知（GLOSSARY「运行通知」，ADR 0020、docs/SEMANTICS.md §6）：兜底——运行失败或被取消时，在写入运行最终状态的同一个事务里，
 * 读取场景当前的设置，满足触发条件就把卡片写进发送队列。卡片只回答「这次运行出事了，是哪个节点、为什么」：
 * 场景、运行、状态、第一个失败的节点和失败原因、出错位置、触发人、打开运行的链接。日常的结果（关注项的值、耗时、各节点的输出）
 * 由场景自己的节点用 `ctx.notify` 发，平台不替用户决定「运行结束该看什么」。
 */
import { chainLabel, FEISHU_BODY_LIMIT_LABEL, nameWithId, shortId } from "@sfly/orchestration";
import { ERROR_LOCATION_LABEL, errorHeadline, type RunNotificationTrigger } from "@sfly/schema";
import { eq } from "drizzle-orm";
import { orchestrations, type RunStatus, runs } from "../db/schema.js";
import type { RunRow, Step } from "../engine/step.js";
import { readNodeError, readRuns } from "../runs/run-read.js";
import { sessionNotifyProblem } from "../sessions/session-notify.js";
import { registeredBots } from "./bot-checks.js";
import type { NewFeishuMessage } from "./feishu-queue.js";
import {
	type CardColor,
	type CardElement,
	escapeCardMarkdown,
	fitCard,
	interactiveCard,
} from "./messages.js";

/** 运行结束时的状态。 */
type FinishedStatus = Exclude<RunStatus, "running">;

/** 触发条件 → 哪些运行结果要发。成功的运行从不发运行通知。 */
const SENDS_ON: Record<RunNotificationTrigger, readonly FinishedStatus[]> = {
	failed: ["failed"],
	failed_or_cancelled: ["failed", "cancelled"],
};

/** 运行结果 → 卡片标题的颜色和副标题（副标题写明状态）。成功的运行不发，所以没有成功。 */
const RESULT: Record<"failed" | "cancelled", { color: CardColor; subtitle: string }> = {
	failed: { color: "red", subtitle: "运行失败" },
	cancelled: { color: "grey", subtitle: "运行已取消" },
};

/** 失败原因那一行最长多少个字符（Unicode 字符数），超出的截断并加「…」：一行摘要也可能很长，不能让卡片超过飞书的上限。 */
const REASON_MAX = 300;

/**
 * 第一个失败的节点和它所在的链（链的名称与监控页一致：「主链」或「子流程 <名称> · <实例短 ID>」）。
 * `node` 已经按「显示名称（节点 ID）」写好（没有显示名称时只有节点 ID）。
 * `reason` 是失败原因的一行，用和运行监控页头同一个函数取（`errorHeadline`）；没有错误信息时是空串。
 * `location` 是出错位置（`error.location`），没有时为 null。
 */
interface FirstFailure {
	chain: string;
	node: string;
	reason: string;
	location: string | null;
}

export interface RunNotificationFacts {
	/** 卡片标题：设置里的标题，空时已换成场景名。 */
	title: string;
	status: "failed" | "cancelled";
	/** 附加说明（Markdown），可以为空。 */
	note: string;
	scenarioName: string;
	runId: string;
	triggeredBy: string;
	/** 第一个失败的节点；没有失败的节点时（例如被取消的运行）为 undefined。 */
	failure: FirstFailure | undefined;
	/** 「查看运行」的链接；没有配置 SFLY_PUBLIC_URL 时没有按钮。 */
	runUrl: string | undefined;
}

/** 截到 {@link REASON_MAX} 个字符（按 Unicode 字符数，不把一个字符截成两半）。 */
function clipReason(text: string): string {
	const chars = [...text];
	return chars.length <= REASON_MAX ? text : `${chars.slice(0, REASON_MAX).join("")}…`;
}

/**
 * 运行通知的卡片：header 是标题，颜色和副标题表示结果；body 依次是附加说明（有的话）、场景名、运行编号、触发人，
 * 第一个失败的节点（所在的链和节点）、失败原因、出错位置（有失败的节点时；出错位置没有时不写）；最后是「查看运行」按钮（有链接时）。
 * 请求体超过 20 KB 时截断附加说明（{@link fitCard}），其余都不动；截了还放不下返回 `too_large`。
 */
export function runNotificationCard(facts: RunNotificationFacts) {
	const result = RESULT[facts.status];
	// 拼进 Markdown 的每一段别人写的文字（场景名、触发人、子流程名称、节点显示名称、失败原因、出错位置）都先转义，
	// 在卡片上按原样显示（{@link escapeCardMarkdown}）；失败原因先按原文截断、再转义。运行编号是十六进制，标签是固定的字。
	const text = escapeCardMarkdown;
	const lines = [
		`**场景**：${text(facts.scenarioName)}`,
		`**运行编号**：${shortId(facts.runId)}`,
		`**触发人**：${text(facts.triggeredBy)}`,
	];
	const failure: CardElement[] = facts.failure
		? [
				{
					tag: "markdown",
					content: [
						`**失败的节点**：${text(facts.failure.chain)}：${text(facts.failure.node)}`,
						...(facts.failure.reason === ""
							? []
							: [`**失败原因**：${text(clipReason(facts.failure.reason))}`]),
						...(facts.failure.location === null
							? []
							: [`**${ERROR_LOCATION_LABEL}**：${text(facts.failure.location)}`]),
					].join("\n"),
				},
			]
		: [];
	const link = facts.runUrl;
	const button: CardElement[] =
		link === undefined
			? []
			: [
					{
						tag: "button",
						text: { tag: "plain_text", content: "查看运行" },
						type: "primary",
						behaviors: [{ type: "open_url", default_url: link }],
					},
				];
	return fitCard(facts.note, (note) =>
		interactiveCard({ title: facts.title, subtitle: result.subtitle, color: result.color }, [
			...(note === "" ? [] : [{ tag: "markdown" as const, content: note }]),
			{ tag: "markdown", content: lines.join("\n") },
			...failure,
			...button,
		]),
	);
}

/**
 * 运行里第一个失败的节点（和控制台、运行监控、运行记录的「第一个失败的节点」相同：运行读取的 `failures` 的第一项），
 * 连同它的失败原因和出错位置。在写入运行最终状态的事务里读（`step.tx`）：运行读取用轻量的那一种（`board`），
 * 失败原因再用一条查询读这个节点的任务行（{@link readNodeError}，打码用同一次读取的 `secrets`），
 * 不读整个运行的输入和输出。
 */
async function firstFailure(step: Step, run: RunRow): Promise<FirstFailure | undefined> {
	const read = (await readRuns(step.tx, [run.id])).get(run.id);
	const first = read?.failures[0];
	if (!read || !first) return undefined;
	const { chain, node } = first;
	const error = await readNodeError(step.tx, {
		runId: run.id,
		chainInstanceId: chain.id,
		nodeId: node.node_id,
		// 包一层：`secrets.mask` 依赖 `this`，直接传出去会抛错；这一步的错误会被保存点接住，结果是卡片悄悄不发。
		maskText: (text) => read.secrets.mask(text),
	});
	return {
		chain: chainLabel(chain.subflow_name ?? null, chain.id),
		node: nameWithId(node.node_id, node.display_name),
		reason: errorHeadline(error?.message),
		location: error?.location ?? null,
	};
}

/** 准备好、等着入队的一条运行通知。 */
export interface PreparedRunNotification {
	message: NewFeishuMessage;
	runId: string;
	bot: string;
}

/**
 * 运行刚结束（在写入最终状态的事务里调用）：读场景当前的运行通知设置，选了机器人而且满足触发条件的（失败，或者
 * 失败和取消），拼好卡片，返回要入队的消息（入队和在运行上记下发给哪个机器人，由调用方在事务的最后做）。成功的运行不发。
 * 机器人已经不存在（或卡片超过 20 KB）时不入队，在运行上记下「未发送」的原因：通知不会拦住运行；这时返回 undefined。
 * 这里的任何一步出错（不认识的触发条件、读失败原因、拼卡片）都会抛出：调用方（{@link EngineNotifications.runFinished}）
 * 在保存点里调用它，接住错误、记一条日志，这次不发，运行照常结束。
 */
export async function prepareRunNotification(
	step: Step,
	input: {
		run: RunRow;
		status: FinishedStatus;
		runUrl: string | undefined;
	},
): Promise<PreparedRunNotification | undefined> {
	const { run, status } = input;
	const [scenario] = await step.tx
		.select()
		.from(orchestrations)
		.where(eq(orchestrations.id, run.orchestrationId));
	const bot = scenario?.runNotifyBot;
	if (!scenario || bot == null) return undefined;
	const sendsOn = SENDS_ON[scenario.runNotifyTrigger];
	if (sendsOn === undefined) {
		// 列上有约束，正常写不进别的值；真遇到了（约束被拿掉、旧版本写进来的）也不能让运行结束失败：由调用方记一条日志。
		throw new Error(
			`场景 ${scenario.id} 的运行通知触发条件 ${JSON.stringify(scenario.runNotifyTrigger)} 不认识，这次不发`,
		);
	}
	if (!sendsOn.includes(status)) return undefined;
	// SENDS_ON 里没有成功：走到这里的只有失败和取消。
	if (status === "success") return undefined;

	const record = (notSent: string | null) =>
		step.tx
			.update(runs)
			.set({ notificationBot: bot, notificationNotSent: notSent })
			.where(eq(runs.id, run.id));
	if (!(await registeredBots(step.tx, run.projectId, [bot])).has(bot)) {
		// 「未发送：机器人已删除」是规格定下的说法（运行抽屉写成「「<机器人>」机器人已删除」），不用任务日志里的整句。
		await record("机器人已删除");
		return undefined;
	}
	// 会话触发的运行只往会话此刻勾选了的机器人发，发起人此刻还要有「运行」范围（#495）。
	const refused = await sessionNotifyProblem(step.tx, run, bot);
	if (refused) {
		await record(refused.notSent);
		return undefined;
	}
	const card = runNotificationCard({
		title: scenario.runNotifyTitle || scenario.name,
		status,
		note: scenario.runNotifyNote,
		scenarioName: scenario.name,
		runId: run.id,
		triggeredBy: run.triggeredBy,
		failure: await firstFailure(step, run),
		runUrl: input.runUrl,
	});
	if ("error" in card) {
		await record(`卡片超过飞书 ${FEISHU_BODY_LIMIT_LABEL} 的上限`);
		return undefined;
	}
	return {
		bot,
		runId: run.id,
		message: {
			project: run.projectId,
			botName: bot,
			source: "run_notification",
			runId: run.id,
			body: card.body,
			now: step.now,
		},
	};
}
