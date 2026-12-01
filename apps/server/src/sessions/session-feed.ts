import type { PersistedSessionEvent, SessionEvent } from "@sfly/schema";
import { Topics } from "../sse/topics.js";
import { REPLAY_BATCH } from "./follow.js";
import { LiveStates } from "./live-state.js";
import { DEFAULT_SESSION_WRITE_LOCK_TIMEOUT_MS, type SessionStoreDeps } from "./session-rows.js";

/**
 * 一个会话的推送指针（{@link SessionFeed.#cursors}）：`published` 是已经推送到的序号；`registered` 是登记过的最大序号
 * （在事务里分配序号的那一刻登记，比 `published` 大说明有已经分配、还没推出去的事件：包括已提交、`announce` 还没调的，
 * 和正在补推、等读库的——补推只会发生在比 `published + 1` 大的序号上，那个序号一定登记过）。
 */
interface PushCursor {
	published: number;
	registered: number;
	usedAt: number;
}

/** 推送指针（{@link SessionFeed.#cursors}）多到这个数时，顺手清掉闲置的（{@link SessionStoreDeps.cursorSweepSize}）。 */
const CURSOR_SWEEP_SIZE = 1_000;
/**
 * 有在途推送（登记过的序号还没推完，包括正在补推）的指针不清：清掉的话，之后这个会话再登记时指针从「本次序号减一」算起，
 * 那条在途的事件在实时流里就再也不推。但「在途」不能永远算：事务分配了序号之后回滚，登记的序号永远推不出去（下一条事件
 * 用同一个序号），所以在途的指针也闲置超过这个时间就清（远远超过一次写的时间，这样的指针不是在途，是留下来的）。
 */
const CURSOR_PENDING_MS = 60 * 60_000;
/** 闲置多久（毫秒）的推送指针可以清掉：写事务最长也只等 {@link DEFAULT_SESSION_WRITE_LOCK_TIMEOUT_MS}，远小于它（{@link SessionStoreDeps.cursorIdleMs}）。 */
const CURSOR_IDLE_MS = 10 * 60_000;

export class SessionFeed {
	constructor(
		private readonly deps: Pick<
			SessionStoreDeps,
			"afterCommit" | "onError" | "cursorSweepSize" | "cursorIdleMs"
		>,
		/** 补推时读库：`published` 之后已经提交的持久事件（{@link SessionQueries.after}）。 */
		private readonly after: (
			sessionId: string,
			after: number,
			limit: number,
		) => Promise<PersistedSessionEvent[]>,
	) {}

	/** 内存里推送指针的个数（测试验证清理用；多了会顺手清掉闲置的）。 */
	get cursorCount(): number {
		return this.#cursors.size;
	}

	/** 按会话 ID 发布的事件：持久的已经落库（带 `seq`、`at`），不持久的只在这里。发布只走 {@link SessionFeed.emit}。 */
	readonly live = new Topics<SessionEvent>();

	/**
	 * 每个会话此刻的现场（快照用，#545）：上一条持久的助手消息之后的增量、正在跑的工具调用和输出的最后一段、最新的插话队列。
	 * 随 {@link SessionFeed.emit} 更新，所以和订阅者收到的事件是同一个先后。只放内存，一轮结束时清掉。
	 */
	readonly liveStates = new LiveStates();

	/** 每个会话一条 Promise 链：这个会话的「落库加发布」和事件流补发的读库依次执行，见 {@link SessionStore.append}。 */
	readonly #chains = new Map<string, Promise<unknown>>();

	/**
	 * 每个会话「已经推送到的持久事件序号」，见 {@link SessionFeed.#publishInOrder}。只在这个会话有写在途时才有意义：
	 * 在事务里拿到会话那一行的锁、分配序号的那一刻登记（{@link SessionFeed.begin}），闲置很久的由 `begin` 顺手清掉。
	 */
	readonly #cursors = new Map<string, PushCursor>();

	/** 上一次清理闲置推送指针的时间（毫秒）。 */
	#sweptAt = 0;

	/**
	 * 在这个会话的链上依次执行：前一个（不论成败）结束了才开始。助手事件的路径（{@link append}、{@link appendFromAssistant}、
	 * 不持久事件的发布、补发读库……）在上面依次执行：一件的「落库加发布」做完，下一件才开始，不持久的增量和持久的事件在事件流里的先后
	 * 就是它们到的先后。**不要在拿着数据库连接或开着事务的时候等这条链**（docs/ARCHITECTURE.md §6.6「会话令牌」）：链上的任务要
	 * 自己去拿连接、拿行锁，等链的一方又占着连接或行锁，就是数据库看不见的死锁。持久事件**推送的顺序**不靠这条链保证，靠
	 * {@link SessionFeed.#publishInOrder}（见那里）。控制面只有一个进程（不是多副本）时成立；多副本要换成数据库的通知（那时再说）。
	 */
	serial<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
		const previous = this.#chains.get(sessionId) ?? Promise.resolve();
		const result = previous.then(run, run);
		const tail = result.catch(() => undefined);
		this.#chains.set(sessionId, tail);
		// 链尾没有后来者时清掉，不让每个会话在 Map 里留一条。
		void tail.then(() => {
			if (this.#chains.get(sessionId) === tail) this.#chains.delete(sessionId);
		});
		return result;
	}

	/** 登记：这个会话有一条序号为 `seq` 的持久事件在事务里（会话那一行已经锁住）。 */
	begin(sessionId: string, seq: number): void {
		const now = Date.now();
		const cursor = this.#cursors.get(sessionId);
		// 第一次登记：比它小的事件要么已经推送过，要么就是这一条之前的写（它们登记过，指针已经在）。
		if (cursor === undefined) {
			this.#cursors.set(sessionId, {
				published: seq - 1,
				registered: seq,
				usedAt: now,
			});
		} else {
			cursor.registered = Math.max(cursor.registered, seq);
			cursor.usedAt = now;
		}
		// 多了才清，而且至多每分钟扫一遍（写路径上不为它多花时间）。
		if (
			this.#cursors.size > (this.deps.cursorSweepSize ?? CURSOR_SWEEP_SIZE) &&
			now - this.#sweptAt > 60_000
		) {
			this.#sweptAt = now;
			const idleMs = this.deps.cursorIdleMs ?? CURSOR_IDLE_MS;
			for (const [id, c] of this.#cursors) {
				// 有在途推送的不清（见 CURSOR_PENDING_MS）。
				const inFlight = c.registered > c.published;
				if (now - c.usedAt > (inFlight ? Math.max(idleMs, CURSOR_PENDING_MS) : idleMs)) {
					this.#cursors.delete(id);
				}
			}
		}
	}

	/**
	 * 提交之后按顺序推送（测试缝 `afterCommit` 在每条推送之前）。要在这个会话的链上调用。
	 * **推送出错（补推时读库失败）只记日志，不抛出去**：事件已经提交了，不能让调用方（`append`、`appendFromAssistant`、
	 * `beginTurn`、`createWithTurn`）把已经提交的写报成失败——发话返回 500、会话却已经是「在做」、助手没收到这一轮，
	 * 项目要等人停止或者兜底才空出来。指针不前进，没推出去的这一条和后面的，下一条事件推送的时候从库里补上，订阅的一方重连读库补发。
	 */
	async publishCommitted(sessionId: string, events: PersistedSessionEvent[]): Promise<void> {
		for (const event of events) {
			try {
				await this.deps.afterCommit?.(sessionId, event);
				await this.#publishInOrder(sessionId, event);
			} catch (error) {
				this.deps.onError?.(`session ${sessionId}: event ${event.seq} not published:`, error);
				return;
			}
		}
	}

	/**
	 * 推送一条已经提交的持久事件，**推送的顺序等于序号的顺序，不漏、不重**。每个会话记着「已经推送到的序号」（`published`）：
	 * - 序号正好是 `published + 1`：直接推；
	 * - 序号不大于 `published`：已经被前面的一次补推推过了，不再推（下面的循环不执行）；
	 * - 序号更大：比它小的别的事件已经提交（会话那一行的行锁保证：提交的先后就是序号的先后）、还没推——比如先提交的平台记录
	 *   还没轮到推送——从库里读 `published` 之后已经提交的事件，按序号推到这一条为止。
	 * 事件流的实时阶段按 `seq` 去重，先推了大的序号，后到的小序号就被当作「已经发过」丢掉，所以顺序不能乱。
	 * 推送中途失败时指针不前进：下一条事件推送的时候从库里补上没推出去的。进程停了，没推出去的事件已经在库里，
	 * 订阅的一方重连读库补发。要在这个会话的链上调用（同一个会话的推送一次一个）。
	 */
	async #publishInOrder(sessionId: string, event: PersistedSessionEvent): Promise<void> {
		const cursor = this.#cursors.get(sessionId) ?? {
			published: event.seq - 1,
			registered: event.seq - 1,
			usedAt: Date.now(),
		};
		this.#cursors.set(sessionId, cursor);
		cursor.usedAt = Date.now();
		if (event.seq === cursor.published + 1) {
			this.emit(sessionId, event);
			cursor.published = event.seq;
			return;
		}
		// 补推（等读库）期间这个指针不会被清：这条事件登记过（`registered` 不小于它的序号），比 `published` 大，算在途。
		while (cursor.published < event.seq) {
			const batch = await this.after(sessionId, cursor.published, REPLAY_BATCH);
			if (batch.length === 0) {
				// 已经提交的事件读不到：不该发生。不空转，把这一条推出去（序号有跳跃，客户端按 seq 去重不受影响）。
				this.emit(sessionId, event);
				cursor.published = event.seq;
				return;
			}
			for (const found of batch) {
				if (found.seq > event.seq) return;
				this.emit(sessionId, found);
				cursor.published = found.seq;
			}
		}
	}

	/**
	 * 发布一条事件的**唯一出口**：先更新这个会话的现场（快照用，{@link SessionFeed.liveStates}），再推给订阅者；两步之间没有别的事，
	 * 所以补发读完切到实时的那一刻读到的现场，等于订阅者到那一刻为止收到的全部。同步，不能加 `await`。
	 */
	emit(sessionId: string, event: SessionEvent, rawText?: string): void {
		this.liveStates.apply(sessionId, event, rawText);
		this.live.publish(sessionId, event);
	}
}
