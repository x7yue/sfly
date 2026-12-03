import { type AssistantEvent, PlatformCommitEvent } from "@sfly/schema";
import { WORKBENCH_UNREACHABLE, WorkbenchError } from "./agent.js";
import type { Clock } from "./clock.js";
import type { LogRedaction } from "./log-redaction.js";
import type { RecordedCommits } from "./recorded-commits.js";
import {
	COMMIT_STOP_MARGIN_MS,
	MIN_COMMIT_BUDGET_MS,
	type SessionManagerOptions,
} from "./session-options.js";
import type { CommitRun, Session, Turn, TurnCommit } from "./session-state.js";
import {
	type CommitResult,
	commitChanges,
	commitEventBody,
	ensureRepository,
	PLATFORM_IDENTITY,
} from "./workspace.js";
import { SHARED_WORKDIR } from "./workspace-shared.js";

export interface TurnWorkspaceDeps {
	/** 会话管理的时钟，和停止一轮的 T0 是同一个（提交的期限从 T0 算）。 */
	clock: Clock;
	/** 下面三个是会话管理构造时定好的数（不在这里再取一次默认值）：停止的硬上限、提交和整理工作区的期限。 */
	stopWaitMs: number;
	commitBudgetMs: number;
	prepareBudgetMs: number;
	/** 平台在每个工作区上次记下的提交号（助手服务自己的数据目录里）：一轮改了什么按它算。 */
	recorded: RecordedCommits;
	connect: SessionManagerOptions["connect"];
	log: SessionManagerOptions["log"];
	logs: LogRedaction;
	/** 整理工作区时补提交的 `platform` 事件，按会话管理发事件的那条路发（打码、存得进去），在「这一轮还没结束」之后同步发出。 */
	emit: (session: Session, turn: Turn, event: AssistantEvent) => void;
	/** 事件发出去之前的最后一步（打码、去掉存不进库的字符）：提交前用它核对真正要发送的事件合规（#752）。 */
	finalize: (session: Session, event: AssistantEvent) => AssistantEvent;
}

/**
 * 一轮开始前整理工作区、一轮结束时提交工作区（#546，见 sessions.ts 文件头）。按**工作区**记的状态（{@link #clean}）在这里，
 * 不按会话。
 *
 * 和会话管理共用一轮的两个字段：`turn.prepare`、`turn.commit` 只由这里写（{@link prepare}、{@link commit} 开始时写、结束时清），
 * 由会话管理取消：结束一轮时取消整理（`#end`），助手服务退出时两个都取消（`shutdown`）；收到停止时会话管理调 {@link shorten}
 * 缩短提交的期限。
 */
export class TurnWorkspace {
	/**
	 * 工作区里没有没提交的改动：这个工作区最近一次的提交做成了（或者没有改动），或者刚初始化。**按工作区记**（工作台地址加路径，和
	 * {@link RecordedCommits} 的键一样），不按会话：同一个工作区上别的会话被打断、提交没做成留下的改动，这个会话下一轮开始前也要先单独提交，
	 * 不能记进它自己的那一轮。助手服务刚启动时没有记录、一轮开始时记成 false：下一轮开始前不是 true 就查一遍有没有留下的改动。
	 */
	readonly #clean = new Map<string, boolean>();

	constructor(private readonly deps: TurnWorkspaceDeps) {}

	/** 提交说明开头的那一段：「<会话标题>（会话 <ID 前 8 位>）」。 */
	#label(session: Session, turn: Turn): string {
		const title = turn.body.session.title.replace(/[\r\n\0]+/g, " ").trim();
		return `${title}（会话 ${session.id.slice(0, 8)}）`;
	}

	/** 提交的作者：这个会话的发起人（昵称）。 */
	#author(turn: Turn): { name: string; email: string } {
		return { name: turn.body.session.created_by, email: PLATFORM_IDENTITY.email };
	}

	/**
	 * 一轮开始、交给 pi 之前整理工作区：不是 git 仓库就初始化（初次提交，不发事件）；是仓库、而且这个工作区不是干净的（{@link #clean}
	 * 不是 true：刚开始、被打断、助手服务重启过、提交出了错，包括同一个工作区上别的会话留下的）就先把留下的改动单独提交，发 `platform` 事件：
	 * 第 1 轮是「会话开始之前工作区里留下的改动」（`turn` 是 1），之后是「第 N-1 轮被打断时留下的改动」（`turn` 是被打断的那一轮，
	 * 事件在这一轮的事件流里发出）。这些改动按平台上次记下的提交算，没记过的退回和 `HEAD` 比（差异开头有说明）。
	 * 出了错只记日志，这一轮照常开始。这一轮被停止、结束时放弃。
	 */
	async prepare(session: Session, turn: Turn): Promise<void> {
		const { name, address, workdir, ticket } = turn.body.workbench;
		const controller = new AbortController();
		turn.prepare = controller;
		const timer = this.deps.clock.setTimeout(() => controller.abort(), this.deps.prepareBudgetMs);
		const agent = this.deps.connect(address, ticket, (line) =>
			this.deps.log(
				`会话 ${session.id} 第 ${turn.number} 轮：${this.deps.logs.forLog(session, line)}`,
			),
		);
		try {
			if (!(await agent.reachable(controller.signal))) {
				throw new WorkbenchError(`${WORKBENCH_UNREACHABLE}：${name}`);
			}
			const created = await ensureRepository(agent, workdir, {
				signal: controller.signal,
				shared: workdir === SHARED_WORKDIR,
			});
			if (created.created) {
				this.#remember(session, address, workdir, created.recorded);
				this.setClean(turn, true);
				return;
			}
			if (this.#isClean(turn)) return;
			const first = turn.number === 1;
			const outcome = await commitChanges(agent, workdir, {
				message: `${this.#label(session, turn)}${first ? "会话开始之前工作区里留下的改动" : `第 ${turn.number - 1} 轮被打断时留下的改动`}`,
				author: this.#author(turn),
				signal: controller.signal,
				diffExtraBytes: session.redactor.longestBytes,
				recorded: this.deps.recorded.get(address, workdir),
				shared: workdir === SHARED_WORKDIR,
				accept: this.#acceptable(session, first ? 1 : turn.number - 1),
				beforeMove: (base) => this.#persistBase(address, workdir, base),
			});
			this.#logIndex(session, turn, outcome.indexError);
			if (outcome.tooMany) {
				// 改动太多：没有提交，工作区记成不干净；这一轮结束时的提交会遇到同样的情况，提示在那时发（一轮一条）。
				this.setClean(turn, false);
				this.deps.log(
					`会话 ${session.id} 第 ${turn.number} 轮：开始前工作区里留下的改动太多，没有提交（${tooManyText(outcome.tooMany)}）`,
				);
				return;
			}
			if (outcome.result && turn.ended) {
				// 提交做成了，但这一轮已经结束、事件发不出去（晚到的事件被丢）：**基准不换**，工作区记成不干净。下一轮开始前的提交
				// 按原来的基准算，会把这些改动记进时间线（接在这个提交后面，是一个只记录的提交），不会留在仓库里、时间线上却没有（#752）。
				this.setClean(turn, false);
				this.deps.log(
					`会话 ${session.id} 第 ${turn.number} 轮：开始前补的提交做成了，但这一轮已经结束：这些改动留给下一轮开始前记进时间线`,
				);
				return;
			}
			this.#remember(session, address, workdir, outcome.recorded);
			this.setClean(turn, true);
			if (outcome.result) {
				this.deps.emit(
					session,
					turn,
					commitEventBody(first ? 1 : turn.number - 1, outcome.result, session.redactor),
				);
			}
		} catch (error) {
			this.deps.log(
				`会话 ${session.id} 第 ${turn.number} 轮：开始前整理工作区（工作台 ${name}）${controller.signal.aborted ? "被放弃了" : "失败"}：${this.deps.logs.forLog(session, error instanceof Error ? error.message : String(error))}`,
			);
		} finally {
			this.deps.clock.clearTimeout(timer);
			agent.close();
			turn.prepare = undefined;
		}
	}

	/**
	 * 提交前的检查：打码、去掉存不进库的字符之后真正要发送的事件，过得了契约（文件数、路径和差异的字节上限）才提交。
	 * 打码会改变路径和差异的长度，只靠助手一侧的上限留的余量保证不了；过不了按改动太多处理（不提交，基准不动）。
	 */
	#acceptable(session: Session, turn: number): (result: CommitResult) => boolean {
		return (result) =>
			PlatformCommitEvent.safeParse(
				this.deps.finalize(session, commitEventBody(turn, result, session.redactor)),
			).success;
	}

	#workspaceKey(turn: Turn): string {
		const { address, workdir } = turn.body.workbench;
		return `${address}\0${workdir}`;
	}

	#isClean(turn: Turn): boolean {
		return this.#clean.get(this.#workspaceKey(turn)) === true;
	}

	setClean(turn: Turn, clean: boolean): void {
		this.#clean.set(this.#workspaceKey(turn), clean);
	}

	/** 提交成功之后把临时索引换到真的索引的位置没做成：提交已经做成了，只记日志（模型那边的索引是旧的）。 */
	#logIndex(session: Session, turn: Turn, error: string | undefined): void {
		if (error === undefined) return;
		this.deps.log(
			`会话 ${session.id} 第 ${turn.number} 轮：提交已经做成，但把索引换到真的位置没做成（工作台上的 git status 会是旧的）：${this.deps.logs.forLog(session, error)}`,
		);
	}

	/** 分支动之前存下这一轮比较用的基准，存不下就抛错（这一轮当作提交失败、改动留给下一轮）；已存着同样的值不重写。 */
	#persistBase(address: string, workdir: string, base: string): void {
		if (this.deps.recorded.get(address, workdir) === base) return;
		this.deps.recorded.set(address, workdir, base);
		if (this.deps.recorded.get(address, workdir) !== base) {
			throw new Error("基准没有存下来（读回来的和写的不一样）");
		}
	}

	/** 记下平台这一刻在这个工作区的提交（下一轮的基准）。写不了（数据目录满了）只记日志：下一轮退回和 `HEAD` 比。 */
	#remember(session: Session, address: string, workdir: string, commit: string | undefined): void {
		if (!commit) return;
		try {
			this.deps.recorded.set(address, workdir, commit);
		} catch (error) {
			this.deps.log(
				`会话 ${session.id}：记不下工作区上次提交的提交号：${this.deps.logs.forLog(session, error instanceof Error ? error.message : String(error))}`,
			);
		}
	}

	/** 这一轮的提交最多还能用多久（毫秒）：停止一轮时不能超过停止的期限。 */
	budget(turn: Turn): number {
		if (!turn.stop) return this.deps.commitBudgetMs;
		const left =
			turn.stop.t0 + this.deps.stopWaitMs - this.deps.clock.now() - COMMIT_STOP_MARGIN_MS;
		return Math.min(this.deps.commitBudgetMs, left);
	}

	/**
	 * 这一轮已经结束、提交还在进行时收到停止（用户停止、结束会话）：停止的期限（协议「停止一轮」，从现在起算）之后控制面自己补结局、
	 * 丢掉晚到的事件，所以提交的期限缩到「现在加停止的硬上限（`stopWaitMs`，协议的 `ASSISTANT_STOP_WAIT_MS`）减余量」（已经更早就不动）；
	 * 剩下的时间不够（不到 {@link MIN_COMMIT_BUDGET_MS}）就放弃，留给下一轮开始之前。
	 */
	shorten(turn: Turn): void {
		const commit = turn.commit;
		// 在停止的一轮提交的期限本来就是从停止的那一刻算的（{@link budget}）。
		if (!commit || turn.stop) return;
		const now = this.deps.clock.now();
		const deadline = now + this.deps.stopWaitMs - COMMIT_STOP_MARGIN_MS;
		if (deadline >= commit.deadline) return;
		this.deps.clock.clearTimeout(commit.timer);
		commit.deadline = deadline;
		if (deadline - now < MIN_COMMIT_BUDGET_MS) {
			commit.timer = undefined;
			commit.controller.abort();
			return;
		}
		commit.timer = this.deps.clock.setTimeout(() => commit.controller.abort(), deadline - now);
	}

	/**
	 * 一轮结束时提交工作区，返回要发的 `platform`（`commit`）事件（没有改动、提交不成时没有），和没有改动时工作区里的嵌套仓库（#786）。
	 * **不抛错**：连不上工作台、git 出错、到了期限都只记日志，这一轮照常结束，改动留给下一轮开始前提交。
	 */
	async commit(session: Session, turn: Turn, budget: number): Promise<TurnCommit | undefined> {
		const { name, address, workdir, ticket } = turn.body.workbench;
		const controller = new AbortController();
		const run: CommitRun = {
			controller,
			deadline: this.deps.clock.now() + budget,
			timer: this.deps.clock.setTimeout(() => controller.abort(), budget),
		};
		turn.commit = run;
		const agent = this.deps.connect(address, ticket, (line) =>
			this.deps.log(
				`会话 ${session.id} 第 ${turn.number} 轮：${this.deps.logs.forLog(session, line)}`,
			),
		);
		try {
			// 工作台不回话时不等整个期限：先问一声（几秒内没有回应就放弃）。问也在期限里：期限先到就不再等。
			if (!(await agent.reachable(controller.signal))) {
				throw new WorkbenchError(`${WORKBENCH_UNREACHABLE}：${name}`);
			}
			const outcome = await commitChanges(agent, workdir, {
				message: `${this.#label(session, turn)}第 ${turn.number} 轮`,
				author: this.#author(turn),
				signal: controller.signal,
				diffExtraBytes: session.redactor.longestBytes,
				recorded: this.deps.recorded.get(address, workdir),
				shared: workdir === SHARED_WORKDIR,
				accept: this.#acceptable(session, turn.number),
				beforeMove: (base) => this.#persistBase(address, workdir, base),
			});
			this.#logIndex(session, turn, outcome.indexError);
			if (outcome.tooMany) {
				// 改动太多：没有提交，基准不动；工作区记成不干净（下一轮开始前再试，改动少下来就记进去）。
				this.setClean(turn, false);
				this.deps.log(
					`会话 ${session.id} 第 ${turn.number} 轮：工作区里的改动太多，没有提交（${tooManyText(outcome.tooMany)}）`,
				);
				return { event: tooManyNotice(outcome.tooMany) };
			}
			this.#remember(session, address, workdir, outcome.recorded);
			this.setClean(turn, true);
			return {
				...(outcome.result && {
					event: commitEventBody(turn.number, outcome.result, session.redactor),
				}),
				...(outcome.nested && { nested: outcome.nested }),
			};
		} catch (error) {
			this.setClean(turn, false);
			this.deps.log(
				`会话 ${session.id} 第 ${turn.number} 轮：提交工作区（工作台 ${name}）${controller.signal.aborted ? "被放弃了" : "失败"}：${this.deps.logs.forLog(session, error instanceof Error ? error.message : String(error))}`,
			);
			return undefined;
		} finally {
			this.deps.clock.clearTimeout(run.timer);
			agent.close();
			turn.commit = undefined;
		}
	}
}

/** 改动太多的说明（日志用）。 */
function tooManyText(tooMany: { files?: number }): string {
	return tooMany.files === undefined ? "文件统计读不完" : `${tooMany.files} 个文件`;
}

/** 改动太多、这一轮没有提交（#752）：时间线上的提示，在 `turn_end` 之前。 */
function tooManyNotice(tooMany: { files?: number }): AssistantEvent {
	const size = tooMany.files === undefined ? "文件太多" : `${tooMany.files} 个文件`;
	return {
		type: "notice",
		kind: "commit_skipped",
		message: `改动太多，没有提交（${size}，超过了平台一次能记的上限）：改动还在工作区里，清理之后下一轮会一起记下`,
	};
}
