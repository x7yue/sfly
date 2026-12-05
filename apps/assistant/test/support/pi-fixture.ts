// SessionPi、PiPool 的单位测试用的环境：不经 SessionManager，直接起假 pi（support/fake-pi.mjs），计时用手动推进的时钟。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASSISTANT_STOP_WAIT_MS } from "@sfly/schema";
import { Redactor } from "../../src/redact.js";
import {
	type PiOwner,
	SessionPi,
	type SessionPiDeps,
	type StartedFor,
} from "../../src/session-pi.js";
import { skillsDir } from "./harness.js";
import { ManualClock } from "./manual-clock.js";

const FAKE_PI = [process.execPath, join(import.meta.dirname, "fake-pi.mjs")];

/** 结束进程的宽限：比任何测试推进的时间都长，进程只在测试收尾时才被 SIGKILL。 */
const LONG_GRACE_MS = 10 * 60_000;

type Events = SessionPiDeps["events"];

export class PiFixture {
	readonly root = realpathSync(mkdtempSync(join(tmpdir(), "sfly-session-pi-")));
	readonly dataDir = join(this.root, "data");
	readonly tmpRoot = join(this.root, "tmp");
	readonly clock = new ManualClock();
	/** 每个会话一个工作区（`mkdir` 由 `spawn` 做）。 */
	readonly started: StartedFor = { workbench: "wb", workdir: join(this.root, "work") };
	readonly logs: string[] = [];
	readonly #pis: SessionPi[] = [];

	constructor() {
		mkdirSync(join(this.dataDir, "sessions"), { recursive: true });
		writeFileSync(join(this.root, "models.json"), JSON.stringify({ providers: {} }));
	}

	/** 一个会话的目录和打码器（和 `newSession` 做的一样）。 */
	owner(id: string = crypto.randomUUID()): PiOwner {
		const dir = join(this.dataDir, "sessions", id);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		return { id, dir, redactor: new Redactor() };
	}

	deps(events: Events): SessionPiDeps {
		return {
			options: {
				dataDir: this.dataDir,
				modelsFile: join(this.root, "models.json"),
				model: undefined,
				piArgv: FAKE_PI,
				hostEnv: { PATH: process.env.PATH },
				skillsDir,
				extension: join(this.root, "unused-extension.mjs"),
				killGraceMs: LONG_GRACE_MS,
			},
			tmpRoot: this.tmpRoot,
			clock: this.clock,
			stopWaitMs: ASSISTANT_STOP_WAIT_MS,
			log: (message) => this.logs.push(message),
			events,
			observeModelValues: () => {},
		};
	}

	/** 一个会话的 `SessionPi`；`events` 默认什么也不记。收尾时统一结束它起的进程。 */
	pi(owner: PiOwner = this.owner(), events: Partial<Events> = {}): SessionPi {
		const pi = new SessionPi(owner, this.deps({ record: () => {}, exit: () => {}, ...events }));
		this.#pis.push(pi);
		return pi;
	}

	/** 结束一个会话的全部进程（`terminate`，宽限用手动时钟推过去，不靠真的等）。 */
	async terminate(pi: SessionPi): Promise<void> {
		const ended = pi.terminate();
		this.clock.advance(2 * LONG_GRACE_MS);
		await ended;
	}

	/** 结束全部进程，删掉测试目录。 */
	async close(): Promise<void> {
		await Promise.all(this.#pis.map((pi) => this.terminate(pi)));
		rmSync(this.root, { recursive: true, force: true });
	}
}
