import { and, asc, count, eq, inArray, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Clock } from "../clock.js";
import type { Db } from "../db/database.js";
import { type FeishuMessageStatus, feishuBots, feishuMessages } from "../db/schema.js";
import type { TaskLogs } from "../logs/task-logs.js";
import type { ProjectId } from "../projects/project-id.js";
import {
	BACKLOG_LIMIT,
	isRetryDue,
	RETRY_DEADLINE_MS,
	retryDelayMs,
	SendRateLimiter,
} from "./delivery-policy.js";
import { type DiscardReason, discardNote, logDiscards } from "./discards.js";
import type { FeishuBots } from "./feishu-bots.js";
import type { FeishuClient } from "./feishu-client.js";
import type { FeishuFailure } from "./feishu-failure.js";
import { botKey } from "./feishu-queue.js";
import { signedBody } from "./signature.js";

type MessageRow = typeof feishuMessages.$inferSelect;

/** 发送队列里的一个机器人：项目 + 名字。 */
interface BotRef {
	project: ProjectId;
	name: string;
}

/** 失败的中文说明：原因、飞书的错误码（原因里没有时补上）和下一步。 */
function describeFailure({ reason, nextStep, code }: FeishuFailure): string {
	const codeNote = code === null || reason.includes(String(code)) ? "" : `（错误码 ${code}）`;
	return `${reason}${codeNote}。下一步：${nextStep}`;
}

/**
 * 投递（GLOSSARY「投递」，ADR 0020）：把发送队列里的消息发给飞书机器人的 Webhook 地址。
 *
 * - 机器人按「项目 + 名字」区分（#502）：两个项目里同名的机器人各有各的队列、投递循环和限速。
 * - 每个机器人一个投递循环：按入队顺序（`seq`）一条一条发，上一条有了结果才发下一条；不同机器人互不影响，
 *   一个机器人不响应（单次请求最多 10 秒）不会挡住别的机器人。
 * - 可重试的失败（网络错误、超时、HTTP 429、5xx、飞书的限流错误码 11232）退避重试：间隔从 1 秒起逐次翻倍，最长 60 秒，
 *   从入队算起 10 分钟还没送达就记为失败。等着重试的消息仍然是队首，后面的消息不会越过它。其他失败只发一次就记为失败。
 * - 每个机器人每秒最多发 5 个请求、每分钟最多 100 个（重试也算）；按请求有了结果（响应回来、失败或超时）的时刻计数，
 *   因为飞书按收到请求的时刻数，那一刻落在发出和响应回来之间。
 * - 单个机器人排队的消息超过 1000 条时，丢弃最旧的。
 * - 机器人登记了签名密钥时（飞书群里开了「签名校验」，#478、ADR 0037），每次发送前按那次发送的控制面时间现算时间戳和签名，
 *   放进请求体顶层；队列里存的请求体不含这两个字段，重试时按那次的时间重新算。
 * - 退避、期限和限速都按控制面时间（注入的时钟，ADR 0018）算，没有定时器：到点与否在每次唤醒时判断。
 *   排好的下一次尝试记在队列里（`next_attempt_at`），控制面重启之后继续按它算。
 * - 最终的结果（送达、失败、丢弃）写成发起这条消息的任务的一条日志：送达是 info，失败或丢弃是 warning；
 *   从不修改节点、任务、链或运行的状态。运行通知的消息没有任务，不写日志。
 * - 每发一次请求，结果记在机器人上（管理页的「最近一次投递」）。
 * - 状态都在 PostgreSQL 里：{@link wake} 在消息入队、周期扫描和控制面启动时调用，已经入队的消息总会被看到，
 *   等着退避或限速的消息也靠周期扫描接着投递。
 * - 控制面关闭时（{@link close}）不再发新的请求，先等还在路上的请求一小段时间（{@link settle}，#896）：这段时间里
 *   回来的结果照常记下，重启后不会再发（被中断的请求可能已经到了飞书，群里会出现两条一样的通知）。过了这段时间还没回来的
 *   才被中断（`FeishuClient.close()`）：被关闭中断的请求不记结果，消息留在队列里，重启后接着投递；飞书没有响应，
 *   不知道它收没收到，这种仍然可能重复。
 * - 删除机器人、换 Webhook 地址之前先{@link pause}：等它正在发的那一条有了结果再改库，改完恢复。这样管理操作的接口返回时，
 *   这个机器人没有在途的请求，也不会再有请求发往改之前的地址（#1170）。已经发出去的那一条收不回来，照实记下结果。
 */
export class FeishuDelivery {
	#closed = false;
	/** 正在投递的机器人（{@link botKey}）。 */
	readonly #draining = new Set<string>();
	/** 正在跑的投递循环（{@link botKey}）：暂停时等它收尾。 */
	readonly #loops = new Map<string, Promise<void>>();
	/**
	 * 暂停中的机器人（{@link botKey}）和暂停了几次（{@link pause}）：删除和换地址可能同时进行，按次数恢复。
	 * 暂停期间不起新的投递循环，正在跑的那个发完手上这一条就结束。
	 */
	readonly #paused = new Map<string, number>();
	/** 投递循环运行期间又有新消息入队的机器人：循环结束前要再看一遍。 */
	readonly #again = new Set<string>();
	readonly #running = new Set<Promise<void>>();
	readonly #limiter = new SendRateLimiter();

	constructor(
		private readonly deps: {
			db: Db;
			clock: Clock;
			bots: FeishuBots;
			client: FeishuClient;
			logs: Pick<TaskLogs, "appendSystem">;
			onError: (error: unknown) => void;
		},
	) {}

	/**
	 * 给每个有排队消息的机器人起一个投递循环（已经在投递的不重复起）。
	 *
	 * 返回的 Promise 在这一轮发现做完、循环都起好时完成：周期扫描等它，虚拟时钟推进到这一刻时查到的东西已经进了循环
	 * （#419）。投递本身不在它里面：发请求是真实的网络往返（单次最多 10 秒），虚拟时钟推不动它，也不会替它挡着——
	 * 周期扫描要是等某个机器人把这一轮发完，一个不响应的机器人就会挡住别的机器人的消息（ADR 0020）。
	 * 要等投递有了结果，用 {@link idle}（关闭时）或者在测试里 `eventually`（#419）。
	 */
	wake(): Promise<void> {
		if (this.#closed) return Promise.resolve();
		return this.#track(this.#start());
	}

	/** 停止接受新的投递：投递循环发完手上这一条就结束。先于 {@link settle} 和 `FeishuClient.close()` 调用。 */
	close(): void {
		this.#closed = true;
	}

	/**
	 * 关闭时等还在路上的请求最多 `graceMs`（真实时间）：在这之内回来的结果照常记下。之后由 `FeishuClient.close()`
	 * 中断剩下的，再 {@link idle}。
	 *
	 * 这里的宽限期不走注入的时钟：关闭路径在 `await settle(…)` 上等它到时，虚拟时钟只在测试推进时才走，
	 * 关闭时没人推进就永远到不了（#419）。等的是已经发出去的请求在真实网络上来回，和业务时间无关。
	 */
	async settle(graceMs: number): Promise<void> {
		let timer: NodeJS.Timeout | undefined;
		const expired = new Promise<void>((resolve) => {
			// biome-ignore lint/plugin/clock-seam: 关闭的宽限期是真实时间（#896）：关闭路径等它到时，虚拟时钟下没人推进就永远到不了
			timer = setTimeout(resolve, graceMs);
		});
		try {
			await Promise.race([this.idle(), expired]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** 等正在进行的投递结束（关闭控制面时在中断请求之后调用）。 */
	async idle(): Promise<void> {
		while (this.#running.size > 0) await Promise.allSettled([...this.#running]);
	}

	/**
	 * 暂停这个机器人的投递，返回恢复的函数（#1170）：删除机器人、换 Webhook 地址这类改库的管理操作在改之前调用，
	 * 改完恢复。返回之后这个机器人没有在途的请求，也不会起新的投递循环，直到恢复；正在发的那一条要等它有了结果
	 * （单次请求最多 10 秒），结果照实记下。已经发出去的请求收不回来：它去的是发出去那一刻读到的地址。
	 *
	 * 恢复要放在 `finally` 里：改库失败时也不能把它一直停着。恢复的函数调用多次没有影响。
	 */
	async pause(project: ProjectId, name: string): Promise<() => void> {
		const key = botKey(project, name);
		this.#paused.set(key, (this.#paused.get(key) ?? 0) + 1);
		// 等这个机器人的投递循环收尾就够了：暂停之后不会起新的循环（#start 跳过暂停的，循环自己也会在发完这一条后结束）。
		await this.#loops.get(key);
		let resumed = false;
		return () => {
			if (resumed) return;
			resumed = true;
			const holds = (this.#paused.get(key) ?? 1) - 1;
			if (holds > 0) this.#paused.set(key, holds);
			else {
				this.#paused.delete(key);
				void this.wake();
			}
		};
	}

	/** 记进在跑的集合、等它结束，把它的结果交给 `onError`；返回这个被跟踪的 Promise（调用方要等它时用，见 {@link wake}）。 */
	#track(work: Promise<void>): Promise<void> {
		const tracked: Promise<void> = work
			.catch(this.deps.onError)
			.finally(() => this.#running.delete(tracked));
		this.#running.add(tracked);
		return tracked;
	}

	async #start(): Promise<void> {
		const queued = await this.deps.db
			.selectDistinct({ project: feishuMessages.projectId, name: feishuMessages.botName })
			.from(feishuMessages)
			.where(eq(feishuMessages.status, "queued"));
		for (const bot of queued) {
			const key = botKey(bot.project, bot.name);
			// 暂停中（正在删除或换地址）：等恢复时的唤醒再看，别在这中间起循环。
			if (this.#paused.has(key)) continue;
			if (this.#draining.has(key)) this.#again.add(key);
			else {
				this.#draining.add(key);
				const loop = this.#track(
					this.#drain(bot).finally(() => {
						this.#draining.delete(key);
						this.#loops.delete(key);
					}),
				);
				this.#loops.set(key, loop);
			}
		}
	}

	/** 这个机器人还在排队的消息。 */
	#queuedFor(bot: BotRef): SQL | undefined {
		return and(
			eq(feishuMessages.projectId, bot.project),
			eq(feishuMessages.botName, bot.name),
			eq(feishuMessages.status, "queued"),
		);
	}

	/** 一个机器人的投递循环：队首发不出去（在等退避、限速或暂停）时结束，下一次唤醒再看。 */
	async #drain(bot: BotRef): Promise<void> {
		const key = botKey(bot.project, bot.name);
		while (!this.#closed && !this.#paused.has(key)) {
			await this.#discardOverflow(bot);
			const [head] = await this.deps.db
				.select()
				.from(feishuMessages)
				.where(this.#queuedFor(bot))
				.orderBy(asc(feishuMessages.seq))
				.limit(1);
			if (!head) {
				if (this.#again.delete(key)) continue;
				return;
			}
			// 查队首的时候被暂停了：这一条还没发出，留给恢复之后的唤醒。
			if (this.#paused.has(key)) return;
			if (!(await this.#deliver(bot, head))) return;
		}
	}

	/** 排队的消息超过上限时，丢弃最旧的。 */
	async #discardOverflow(bot: BotRef): Promise<void> {
		const [row] = await this.deps.db
			.select({ queued: count() })
			.from(feishuMessages)
			.where(this.#queuedFor(bot));
		const excess = (row?.queued ?? 0) - BACKLOG_LIMIT;
		if (excess <= 0) return;
		const oldest = this.deps.db
			.select({ seq: feishuMessages.seq })
			.from(feishuMessages)
			.where(this.#queuedFor(bot))
			.orderBy(asc(feishuMessages.seq))
			.limit(excess);
		await this.#discard(bot, "backlog", inArray(feishuMessages.seq, oldest));
	}

	/** 把这个机器人还在排队的消息（`only` 限定范围）记为已丢弃，并写进发起它们的任务的日志。 */
	async #discard(bot: BotRef, reason: DiscardReason, only?: SQLWrapper): Promise<void> {
		const discarded = await this.deps.db
			.update(feishuMessages)
			.set({
				status: "discarded",
				lastError: discardNote(reason, bot.name),
				nextAttemptAt: null,
				finishedAt: this.deps.clock.now(),
			})
			.where(and(this.#queuedFor(bot), only))
			.returning({ taskId: feishuMessages.taskId });
		await logDiscards(this.deps.logs, discarded, reason, bot.name);
	}

	/**
	 * 投递队首的消息；返回 false 表示现在还不能发（在等退避或限速），投递循环先结束。
	 * 这个项目里没有这个机器人（已删除；别的项目里同名的不算）时，它排队的消息都丢弃。
	 */
	async #deliver(ref: BotRef, message: MessageRow): Promise<boolean> {
		const bot = await this.deps.bots.get(ref.project, ref.name);
		if (!bot) {
			await this.#discard(ref, "bot_removed");
			return true;
		}
		const key = botKey(ref.project, ref.name);
		const now = this.deps.clock.now().getTime();
		if (!isRetryDue(message.nextAttemptAt, now)) return false;
		if (this.#limiter.waitMs(key, now) > 0) return false;
		// 上面等查询的时候可能已经开始关闭：关了就不发，留在队列里重启后再发。宽限期只给关闭那一刻已经在路上的请求，
		// 这时才发出的请求如果赶不上宽限期被中断，飞书可能已经收到，重启后又重复（#896）。
		if (this.#closed) return false;

		// 签名按这次发送的控制面时间现算（#478）：队列里存的请求体不带时间戳和签名，重试时自然是新的时间。
		const body =
			bot.signatureSecret === null
				? message.body
				: signedBody(message.body, bot.signatureSecret, this.deps.clock.now());
		const result = await this.deps.client.send(bot.webhookUrl, body, {
			signed: bot.signatureSecret !== null,
		});
		const at = this.deps.clock.now();
		this.#limiter.record(key, at.getTime());
		// 被关闭中断的请求不记结果：不知道飞书收没收到，留在队列里，重启后接着投递。别的结果（包括关闭之后、中断之前回来的）
		// 照常记下：送达了的再发一次，群里就是两条一样的通知（#896）。
		if (!result.ok && this.deps.client.closed) return true;
		const attempts = message.attempts + 1;
		const name = `飞书机器人「${bot.name}」`;
		if (result.ok) {
			const retried = attempts > 1 ? `（第 ${attempts} 次尝试送达）` : "";
			await this.#finish(message, "delivered", attempts, at, `已送达${name}${retried}`, null);
			return true;
		}
		const detail = describeFailure(result.failure);
		const age = at.getTime() - message.enqueuedAt.getTime();
		if (!result.failure.retryable) {
			await this.#finish(message, "failed", attempts, at, `${name}投递失败：${detail}`, detail);
		} else if (age >= RETRY_DEADLINE_MS) {
			const gaveUp = `共尝试 ${attempts} 次，从入队起超过 ${RETRY_DEADLINE_MS / 60_000} 分钟仍没有送达；最后一次的原因：${detail}`;
			await this.#finish(message, "failed", attempts, at, `${name}投递失败：${gaveUp}`, detail);
		} else {
			// 下一次最迟在期限那一刻：期限到了也要再试最后一次，再失败才记为失败。
			const retryAt = Math.min(
				at.getTime() + retryDelayMs(attempts),
				message.enqueuedAt.getTime() + RETRY_DEADLINE_MS,
			);
			await this.#record(
				message,
				{ status: "queued", attempts, nextAttemptAt: new Date(retryAt), lastError: detail },
				{ at, ok: false, error: detail },
			);
		}
		return true;
	}

	/** 记下最终的结果，再写进发起这条消息的任务的日志。 */
	async #finish(
		message: MessageRow,
		status: Exclude<FeishuMessageStatus, "queued" | "discarded">,
		attempts: number,
		at: Date,
		text: string,
		error: string | null,
	): Promise<void> {
		const recorded = await this.#record(
			message,
			{ status, attempts, nextAttemptAt: null, lastError: status === "delivered" ? null : text },
			{ at, ok: status === "delivered", error },
		);
		if (!recorded || message.taskId === null) return;
		await this.deps.logs.appendSystem(
			message.taskId,
			status === "delivered" ? "info" : "warn",
			text,
		);
	}

	/**
	 * 记下这一次请求的结果：消息的状态和尝试次数、排好的下一次尝试，以及机器人上的「最近一次投递」，在同一个事务里。
	 * 只改还在排队的消息（机器人被删除时它们已经被丢弃）；消息已经不在排队时返回 false，什么也不记。
	 */
	async #record(
		message: MessageRow,
		change: {
			status: Exclude<FeishuMessageStatus, "discarded">;
			attempts: number;
			nextAttemptAt: Date | null;
			lastError: string | null;
		},
		request: { at: Date; ok: boolean; error: string | null },
	): Promise<boolean> {
		return this.deps.db.transaction(async (tx) => {
			const [updated] = await tx
				.update(feishuMessages)
				.set({ ...change, finishedAt: change.status === "queued" ? null : request.at })
				.where(and(eq(feishuMessages.seq, message.seq), eq(feishuMessages.status, "queued")))
				.returning({ seq: feishuMessages.seq });
			if (!updated) return false;
			// 按项目 + 名字回写。删除和换地址的路由会先暂停投递、等这一条有了结果再改库（#1170），正常路径上这里不会
			// 改到新的机器人；兜底仍然要挡住消息已经不在排队的情况（不在排队就不回写，见上）。
			await tx
				.update(feishuBots)
				.set({
					lastDeliveryAt: request.at,
					lastDeliveryOk: request.ok,
					lastDeliveryError: request.error,
				})
				.where(
					and(eq(feishuBots.projectId, message.projectId), eq(feishuBots.name, message.botName)),
				);
			return true;
		});
	}
}
