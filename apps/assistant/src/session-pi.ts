import { createWriteStream, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Clock, Timer } from "./clock.js";
import { cleanupLaunch, launchPaths, prepareLaunch, writeContextFile } from "./launch.js";
import { describeError } from "./output.js";
import { KILL_GRACE_MS, PiProcess } from "./pi-process.js";
import type { Redactor } from "./redact.js";
import type { SessionManagerOptions } from "./session-options.js";
import type { Ending } from "./session-state.js";
import { emptyDir } from "./session-util.js";
import { mirrorSkillsLocally } from "./skills.js";
import { StartError } from "./start-error.js";

/** pi 进程是按哪个工作台、哪个工作区起的：换了就重起。 */
export interface StartedFor {
	workbench: string;
	workdir: string;
}

/** {@link SessionPi} 属于哪个会话：只用到这三样。 */
export interface PiOwner {
	id: string;
	dir: string;
	redactor: Redactor;
}

/**
 * 现在的 pi 进程发来的东西。**只有现在的进程的**会到这里：被关掉的、卡住的旧进程的记录不通知（只写 `events.jsonl`），
 * 它们的退出只在 {@link SessionPi} 里记账。两个方法都在 pi 的事件里**同步**调用，调用时 {@link SessionPi} 已经记完账：
 * 退出通知到的时候 `process` 已经是 `undefined`、`retiring` 已经不含它，中间没有 `await`。
 */
interface PiEvents {
	/** pi 的一条记录（解析过的 JSON；不是 JSON 的行给 `undefined`）。 */
	record(process: PiProcess, record: Record<string, unknown> | undefined): void;
	/** 现在的进程退出了。 */
	exit(process: PiProcess, code: number | null, signal: NodeJS.Signals | null): void;
}

/** 现在的进程，和只跟着它的东西（进程没了它们跟着没了）。 */
interface Current {
	process: PiProcess;
	startedFor: StartedFor;
	/** 这个进程的临时目录（`TMPDIR`）：一轮结束时清空，进程退出时 `cleanupLaunch` 整个删掉。 */
	tmpDir: string;
	/**
	 * 恢复检查做完了（sessions.ts 文件头「恢复」）。新起的进程在检查做完之前是没验过的：这一轮在检查做完之前被结束时它
	 * 留着，下一轮复用它之前先把检查补做完，不能直接交 `prompt`。
	 */
	verified: boolean;
}

/** 被关掉的、或者 SIGKILL 之后还没退出的进程：它退出之前不能起新的 pi，也还算进上限。 */
interface Retiring {
	process: PiProcess;
	/** 等它退出。 */
	done: Promise<void>;
	/** SIGKILL 之后还没退出（硬上限到了的那一轮留下的）：不是被关掉的。 */
	stuck: boolean;
	/** 它还没退出时，这一轮结束要清空的临时目录（从现在的进程那里带过来）。 */
	tmpDir: string;
}

/** `extension_error` 事件里的事件名：只取字符串，限制长度和字符；其余的字段一概不用。 */
function extensionEventName(value: unknown): string {
	if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,64}$/.test(value)) return "（不明）";
	return value;
}

export interface SessionPiDeps {
	/** 启动 pi 用到的几样（见 {@link SessionManagerOptions}）。 */
	options: Pick<
		SessionManagerOptions,
		| "dataDir"
		| "modelsFile"
		| "model"
		| "piArgv"
		| "hostEnv"
		| "skillsDir"
		| "extension"
		| "killGraceMs"
	>;
	/** pi 进程的临时目录建在这下面（{@link piTmpRoot}）。 */
	tmpRoot: string;
	clock: Clock;
	/** 等旧进程退出的上限（协议的 `ASSISTANT_STOP_WAIT_MS`，测试里改短）。 */
	stopWaitMs: number;
	log: (message: string) => void;
	/** 把模型密钥的值登记进日志的表。 */
	observeModelValues: (values: readonly string[]) => void;
	events: PiEvents;
}

/**
 * 一个会话的 pi 进程的归属（#1072）：谁起、谁关、旧的有没有退完都在这里，别处只能通过下面的方法改它们。
 *
 * 一个会话任何时候最多有一个**现在的**进程（{@link process}）和一个**正在退出的**进程（{@link retiring}），而且新的进程只在
 * 没有正在退出的进程时才起（{@link spawn} 不满足就抛错）：不会有两个 pi 同时写同一个会话文件（协议「结束会话」）。
 * 谁启动：只有 {@link spawn}。谁关：优雅地关（关 stdin，宽限之后 SIGTERM，再宽限之后 SIGKILL）只有 {@link close}；
 * SIGKILL 之后还没退出的只有 {@link abandon}。旧进程退完了没有：只有 {@link waitRetired} 判断。
 *
 * 一轮的状态（在做、在停止、插话、结局）不在这里：这里只回答「pi 进程发生了什么」。
 */
export class SessionPi {
	#current: Current | undefined;
	#retiring: Retiring | undefined;

	constructor(
		private readonly owner: PiOwner,
		private readonly deps: SessionPiDeps,
	) {}

	/** 现在的进程。 */
	get process(): PiProcess | undefined {
		return this.#current?.process;
	}

	/** 现在有进程，而且它还没有退出。 */
	get alive(): boolean {
		return this.#current !== undefined && !this.#current.process.exited;
	}

	/** 正在退出的进程数（0 或 1）：算进上限，退出之前不能起新的。 */
	get retiring(): number {
		return this.#retiring ? 1 : 0;
	}

	/** 现在的进程还没做完恢复检查。 */
	get unverified(): boolean {
		return this.#current !== undefined && !this.#current.verified;
	}

	/** 现在的进程是不是按这个工作台、这个工作区起的。 */
	startedFor(wanted: StartedFor): boolean {
		const started = this.#current?.startedFor;
		return started?.workbench === wanted.workbench && started.workdir === wanted.workdir;
	}

	/** `process` 做完了恢复检查。它已经不是现在的进程时什么也不做。 */
	verify(process: PiProcess | undefined): void {
		const current = this.#current;
		if (current && current.process === process) current.verified = true;
	}

	/**
	 * 起一个新的 pi，成为现在的进程。`verified`：恢复检查已经不用做了（换了新会话之后起的那个是空会话，已经知道了）。
	 * 还有正在退出的进程时抛错：调用方要先 {@link waitRetired}（两条启动的路，`#start` 和 `#restoreContext`，都先等了；
	 * 这是程序错误，不是用户能遇到的状态）。
	 */
	spawn(startedFor: StartedFor, verified = false): PiProcess {
		if (this.#retiring) {
			throw new Error("程序错误：上一个 pi 进程还没有退出就要起新的，调用方要先 waitRetired");
		}
		const owner = this.owner;
		const { options, log } = this.deps;
		const paths = launchPaths(owner.dir, options.extension, startedFor.workdir);
		// 两边路径相同：助手容器里建同一个工作区（空的，镜像里有 /work），skill 放进同一个位置。
		mkdirSync(startedFor.workdir, { recursive: true });
		mirrorSkillsLocally(options.skillsDir, startedFor.workdir);
		writeContextFile(paths.contextFile, startedFor.workbench, startedFor.workdir);
		const launch = prepareLaunch({
			sessionId: owner.id,
			paths,
			dataDir: options.dataDir,
			modelsFile: options.modelsFile,
			model: options.model,
			piArgv: options.piArgv,
			hostEnv: options.hostEnv,
			tmpRoot: this.deps.tmpRoot,
		});
		// 启动 pi 之前登记模型密钥的值。
		try {
			owner.redactor.add(launch.modelSecrets.session, { toExtension: false });
		} catch (error) {
			cleanupLaunch(launch, startedFor.workdir, owner.id);
			throw new StartError("没能准备好按值打码的模型密钥，这一轮没有开始（原文记在日志里）", error);
		}
		this.deps.observeModelValues(launch.modelSecrets.log);
		// pi 原始事件的副本（打过码，排查用）：异步写，`turn_end` 不等它落盘（#684）。它不在协议里、没有谁据它做决定，
		// 等它会让每一轮的结局多一次磁盘往返、多一种失败；要读它的（测试、排查）等它写完再读。
		const raw = createWriteStream(join(owner.dir, "events.jsonl"), { flags: "a", mode: 0o600 });
		raw.on("error", (error) =>
			log(`会话 ${owner.id}：写 events.jsonl 失败：${describeError(error)}`),
		);
		const stderr = owner.redactor.stream();
		const process = new PiProcess({
			argv: launch.argv,
			cwd: launch.cwd,
			env: launch.env,
			stderrPath: join(owner.dir, "pi-stderr.log"),
			// pi 的标准错误也是日志：写下之前打码。
			filterStderr: { push: (text) => stderr.push(text), flush: () => stderr.flush() },
			onStderrError: (error) =>
				log(`会话 ${owner.id}：写 pi-stderr.log 失败：${describeError(error)}`),
			killGraceMs: options.killGraceMs,
			clock: this.deps.clock,
			onRecord: (record, line) => {
				// 命令输出的每一次更新都是到这一刻为止的全部输出：不再整份存一遍（工具结束时的结果里有）。
				if (record?.type !== "tool_execution_update") {
					raw.write(`${owner.redactor.redact(line)}\n`);
				}
				if (record?.type === "extension_error") {
					log(
						`会话 ${owner.id}：pi 扩展的 \`${extensionEventName(record.event)}\` 处理函数抛错（原文不记）`,
					);
				}
				if (this.#current?.process === process) this.deps.events.record(process, record);
			},
			onExit: (code, signal) => {
				raw.end();
				// 这次启动新建的设置目录、临时目录用完就删（不和别的进程、别的会话共用）。
				cleanupLaunch(launch, startedFor.workdir, owner.id);
				this.#exited(process, code, signal);
			},
		});
		this.#current = { process, startedFor, tmpDir: launch.tmpDir, verified };
		return process;
	}

	/**
	 * 关掉现在的进程：**只用于空闲的进程**（关 stdin，#539 第 8 题；宽限之后 SIGTERM，再宽限之后 SIGKILL）。它不再是现在的
	 * 进程，退出之前是「正在退出」的（算进上限，新的进程要等它退出再起）。没有活着的进程时什么也不做。
	 */
	close(): void {
		const current = this.#current;
		if (!current || current.process.exited) return;
		this.#current = undefined;
		this.#retiring = {
			process: current.process,
			done: current.process.close(this.deps.options.killGraceMs ?? KILL_GRACE_MS),
			stuck: false,
			tmpDir: current.tmpDir,
		};
	}

	/**
	 * 现在的进程在 SIGKILL 之后还没退出（停止一轮到了硬上限）：不再复用，挪到「正在退出」并记成卡住的，之后的一轮等它退出
	 * 再起新的。返回有没有这样一个进程；没有活着的进程时什么也不做、返回 false。
	 */
	abandon(): boolean {
		const current = this.#current;
		if (!current || current.process.exited) return false;
		this.#current = undefined;
		this.#retiring = {
			process: current.process,
			done: current.process.wait(),
			stuck: true,
			tmpDir: current.tmpDir,
		};
		return true;
	}

	/**
	 * 等正在退出的进程退出（回收、换工作区、`end`、卡住的）：返回 `"ready"` 才能起新的 pi。`cancelled()` 为真（调用方这一轮
	 * 已经被结束或停止了）时返回 `"cancelled"`，调用方什么也不做；等了 `stopWaitMs` 旧进程还没退出（SIGKILL 之后也没有，
	 * 只有卡在不可中断的状态才会）时返回这一轮的结局（`failed`，原因说是哪一种旧进程）。没有正在退出的进程时马上就绪。
	 */
	async waitRetired(cancelled: () => boolean): Promise<"ready" | "cancelled" | Ending> {
		const retiring = this.#retiring;
		if (!retiring) return cancelled() ? "cancelled" : "ready";
		let timer: Timer | undefined;
		const gaveUp = await Promise.race([
			retiring.done.then(() => false),
			new Promise<boolean>((resolve) => {
				timer = this.deps.clock.setTimeout(() => resolve(true), this.deps.stopWaitMs);
			}),
		]);
		this.deps.clock.clearTimeout(timer);
		if (cancelled()) return "cancelled";
		if (!gaveUp) return "ready";
		return {
			outcome: "failed",
			reason: retiring.stuck
				? "上一轮的 pi 进程没有退出，所以这一轮没有开始"
				: "上一个 pi 进程（正在关闭）没有退出，所以这一轮没有开始",
		};
	}

	/** 直接结束全部（助手服务退出）：不等 `abort`，先关 stdin、SIGTERM，宽限之后 SIGKILL。 */
	async terminate(): Promise<void> {
		await Promise.all([this.#current?.process.terminate(), this.#retiring?.process.terminate()]);
	}

	/**
	 * 一轮结束了：清空这个会话最近那个进程的临时目录（现在的进程的；没有现在的进程时是正在退出的那个的：SIGKILL 之后还没退出
	 * 的进程，目录要等它退出时才整个删，这一轮的输出不能留到那时）。进程已经退出、目录已经删了时什么也不做。
	 */
	emptyTmp(): void {
		const dir = (this.#current ?? this.#retiring)?.tmpDir;
		if (dir) emptyDir(dir);
	}

	/** 进程退出：先记账，**再**通知（同步，中间没有 `await`）；退出的不是现在的进程时不通知。 */
	#exited(process: PiProcess, code: number | null, signal: NodeJS.Signals | null): void {
		if (this.#retiring?.process === process) this.#retiring = undefined;
		if (this.#current?.process !== process) return;
		this.#current = undefined;
		this.deps.events.exit(process, code, signal);
	}
}
