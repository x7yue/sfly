// 模型密钥的值在一个会话里怎么登记、登记到哪里：SessionPi 起 pi 的顺序、两张表各自出错的后果、各个出口都打码、
// 来源去重（只用来打码的值不交给扩展）。
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogRedaction } from "../src/log-redaction.js";
import { Redactor } from "../src/redact.js";
import type { PiOwner } from "../src/session-pi.js";
import { SessionPi } from "../src/session-pi.js";
import type { Session } from "../src/session-state.js";
import { StartError } from "../src/start-error.js";
import type { TurnConfig } from "../src/turn-config.js";
import { eventually } from "./support/eventually.js";
import { Harness } from "./support/harness.js";
import { PiFixture } from "./support/pi-fixture.js";

// 起进程的那一刻做什么、起了几个：真的 PiProcess 照常起，只在构造函数最前面（`super` 之前）插一步。
const spy = vi.hoisted(() => ({
	count: 0,
	onConstruct: undefined as undefined | (() => void),
}));
vi.mock("../src/pi-process.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/pi-process.js")>();
	class SpyPiProcess extends actual.PiProcess {
		constructor(...args: ConstructorParameters<typeof actual.PiProcess>) {
			spy.count += 1;
			spy.onConstruct?.();
			super(...args);
		}
	}
	return { ...actual, PiProcess: SpyPiProcess };
});

const FAKE_PI = [process.execPath, join(import.meta.dirname, "support", "fake-pi.mjs")];
const KEY = "model-key-value-0123";
const KEY_B = "model-key-other-4567";
const MASKED = "******";

const fileWith = (apiKey: string): string =>
	JSON.stringify({ providers: { p: { models: [{ id: "m" }], apiKey } } });

beforeEach(() => {
	spy.count = 0;
	spy.onConstruct = undefined;
});

// ---------------------------------------------------------------------------
// SessionPi：起 pi 之前登记
// ---------------------------------------------------------------------------

describe("SessionPi 起进程的顺序和出错", () => {
	let f: PiFixture;
	const spawned: SessionPi[] = [];
	beforeEach(() => {
		f = new PiFixture();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const pi of spawned.splice(0)) await f.terminate(pi);
		await f.close();
	});

	/** 用指定的模型文件和环境起一个 `SessionPi`，`observeModelValues` 记下收到的值。 */
	function build(
		text: string,
		env: Record<string, string>,
		observe?: (values: readonly string[]) => void,
	) {
		writeFileSync(join(f.root, "models.json"), text);
		const owner: PiOwner = f.owner();
		const observed: string[][] = [];
		const deps = f.deps({ record: () => {}, exit: () => {} });
		deps.options = { ...deps.options, hostEnv: { PATH: process.env.PATH, ...env } };
		deps.observeModelValues = (values) => {
			observed.push([...values]);
			observe?.(values);
		};
		const pi = new SessionPi(owner, deps);
		spawned.push(pi);
		return { pi, owner, observed };
	}

	it("登记顺序 A：起进程的那一刻，会话的表和日志的表都已经登记（同步）", () => {
		const { pi, owner, observed } = build(fileWith("$KEY_A"), { KEY_A: KEY });
		const seen: { session?: string; log?: boolean } = {};
		spy.onConstruct = () => {
			seen.session = owner.redactor.redact(`x ${KEY} y`);
			seen.log = observed.flat().includes(KEY);
		};
		pi.spawn(f.started);
		expect(spy.count).toBe(1);
		expect(seen).toEqual({ session: `x ${MASKED} y`, log: true });
	});

	it("登记顺序 B：登记的是起进程用的那份文件里的值，起了之后文件换了也不改已登记的", () => {
		const { pi, owner, observed } = build(fileWith("$KEY_A"), { KEY_A: KEY, KEY_B });
		pi.spawn(f.started);
		writeFileSync(join(f.root, "models.json"), fileWith("$KEY_B"));
		expect(observed.flat()).toContain(KEY);
		expect(observed.flat()).not.toContain(KEY_B);
		expect(owner.redactor.redact(KEY)).toBe(MASKED);
		expect(owner.redactor.redact(KEY_B)).toBe(KEY_B);
	});

	it("登记顺序 C：起进程之后马上换文件：日志里之前登记的值照样打码，新文件引用的值也打码", () => {
		const env = { KEY_A: KEY, KEY_B };
		const logs: string[] = [];
		const table = new LogRedaction({
			modelsFile: join(f.root, "models.json"),
			hostEnv: { PATH: process.env.PATH, ...env },
			log: (message) => logs.push(message),
		});
		const { pi, owner } = build(fileWith("$KEY_A"), env, (values) =>
			table.observeModelValues(values),
		);
		pi.spawn(f.started);
		writeFileSync(join(f.root, "models.json"), fileWith("$KEY_B"));
		const session = { redactor: owner.redactor } as unknown as Session;
		expect(table.forLog(session, `a ${KEY} b ${KEY_B} c`)).toBe(`a ${MASKED} b ${MASKED} c`);
		expect(logs).toEqual([]);
	});

	it("登记顺序 D：同一个会话后起的进程：换了文件之后，新文件里的值也登记到会话的表", async () => {
		const { pi, owner } = build(fileWith("$KEY_A"), { KEY_A: KEY, KEY_B });
		pi.spawn(f.started);
		await f.terminate(pi);
		writeFileSync(join(f.root, "models.json"), fileWith("$KEY_B"));
		pi.spawn(f.started);
		expect(owner.redactor.redact(`${KEY} ${KEY_B}`)).toBe(`${MASKED} ${MASKED}`);
	});

	it("会话的表登记不上：不起进程，清掉这次的设置目录和临时目录，抛出开始失败的错误（里面没有值）", () => {
		const { pi, observed } = build(fileWith("$KEY_A"), { KEY_A: KEY });
		const add = Redactor.prototype.add;
		vi.spyOn(Redactor.prototype, "add").mockImplementation(function (
			this: Redactor,
			values: Iterable<string>,
			options?: { toExtension?: boolean },
		) {
			const list = [...values];
			if (options?.toExtension === false && list.includes(KEY)) throw new TypeError(`坏了 ${KEY}`);
			add.call(this, list, options);
		});
		let error: unknown;
		try {
			pi.spawn(f.started);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(StartError);
		expect((error as StartError).message).not.toContain(KEY);
		expect((error as StartError).cause).toBeInstanceOf(TypeError);
		expect(spy.count).toBe(0);
		expect(pi.process).toBeUndefined();
		expect(observed).toEqual([]);
		const agents = join(f.dataDir, "agents");
		expect(existsSync(agents) ? readdirSync(agents) : []).toEqual([]);
		expect(existsSync(f.tmpRoot) ? readdirSync(f.tmpRoot) : []).toEqual([]);
	});

	it("日志的表登记出错：只影响日志，进程照常起", () => {
		const logs: string[] = [];
		const table = new LogRedaction({
			modelsFile: join(f.root, "models.json"),
			hostEnv: { PATH: process.env.PATH, KEY_A: KEY },
			log: (message) => logs.push(message),
		});
		const { pi } = build(fileWith("$KEY_A"), { KEY_A: KEY }, (values) =>
			table.observeModelValues(values),
		);
		const add = Redactor.prototype.add;
		vi.spyOn(Redactor.prototype, "add").mockImplementation(function (
			this: Redactor,
			values: Iterable<string>,
			options?: { toExtension?: boolean },
		) {
			const list = [...values];
			if (options === undefined && list.includes(KEY)) throw new TypeError("打码器坏了");
			add.call(this, list, options);
		});
		expect(() => pi.spawn(f.started)).not.toThrow();
		expect(spy.count).toBe(1);
		expect(logs.join("\n")).not.toContain(KEY);
	});
});

// ---------------------------------------------------------------------------
// 来源去重
// ---------------------------------------------------------------------------

describe("同一个值的两种来源", () => {
	it("模型值先、secret 环境变量后：交给扩展的值里有它", () => {
		const redactor = new Redactor();
		redactor.add([KEY], { toExtension: false });
		expect(redactor.values).toEqual([]);
		redactor.add([KEY]);
		expect(redactor.values).toEqual([KEY]);
		expect(redactor.redact(KEY)).toBe(MASKED);
	});

	it("secret 环境变量先、模型值后：交给扩展的值里仍有它", () => {
		const redactor = new Redactor();
		redactor.add([KEY]);
		redactor.add([KEY], { toExtension: false });
		expect(redactor.values).toEqual([KEY]);
		expect(redactor.redact(KEY)).toBe(MASKED);
	});

	it("只有模型值：交给扩展的值里没有它，照样打码", () => {
		const redactor = new Redactor();
		redactor.add([KEY], { toExtension: false });
		expect(redactor.values).toEqual([]);
		expect(redactor.redact(`a ${KEY}`)).toBe(`a ${MASKED}`);
		expect(redactor.empty).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// 整个会话：真的 SessionManager、假的 pi
// ---------------------------------------------------------------------------

describe("会话里各个出口都按模型值打码", () => {
	let h: Harness | undefined;
	afterEach(async () => {
		vi.restoreAllMocks();
		await h?.close();
		h = undefined;
	});

	const start = (hostKey = KEY) =>
		Harness.start({
			piArgv: FAKE_PI,
			hostEnv: {
				PATH: process.env.PATH,
				FAKE_MODEL_KEY: hostKey,
				SFLY_ASSISTANT_SECRET: "s".repeat(32),
			},
		});
	const sessionFile = (harness: Harness, id: string, name: string): string =>
		join(harness.dataDir, "sessions", id, name);
	const turnFile = (harness: Harness, id: string): TurnConfig =>
		JSON.parse(readFileSync(sessionFile(harness, id, "turn.json"), "utf8")) as TurnConfig;

	it("各出口 A：事件、pi 原始事件、日志、对话记录、标准错误记录、提交事件里都没有明文", async () => {
		h = await start();
		const id = crypto.randomUUID();
		// 第 1 轮：模型的话和工具的输出里有这个值。
		await h.prompt(id, { text: `secret:${KEY}` });
		await h.turnEnd(id, 1);
		// 第 2 轮：pi 的标准错误里有这个值（分两次写）。
		await h.prompt(id, { turn: 2, text: `stderr:${KEY}` });
		await h.turnEnd(id, 2);
		// 第 3 轮：工作区里的文件名和内容有这个值。
		await h.prompt(id, {
			turn: 3,
			text: `run:printf '%s\\n' ${KEY} > n-${KEY}.txt;;settle`,
		});
		await h.turnEnd(id, 3);

		const events = h.events.of(id).map((r) => r.event);
		const deltas = events.flatMap((e) => (e.type === "assistant_delta" ? [e.text] : [])).join("");
		expect(deltas).toContain(`令牌是 ${MASKED} 。`);
		expect(events.find((e) => e.type === "assistant_message")).toMatchObject({
			text: `令牌是 ${MASKED} 。`,
		});
		expect(events.find((e) => e.type === "tool_call")).toMatchObject({ title: `echo ${MASKED}` });
		const output = events.flatMap((e) => (e.type === "tool_output" ? [e.text] : [])).join("");
		expect(output).toContain(`TOKEN=${MASKED}`);
		const result = events.find((e) => e.type === "tool_result");
		expect(result).toMatchObject({ is_error: false });
		expect(result?.type === "tool_result" ? result.text : "").toContain(`TOKEN=${MASKED}`);

		const commit = events.find((e) => e.type === "platform");
		expect(commit?.type === "platform" ? commit.files.map((file) => file.path) : []).toEqual([
			`n-${MASKED}.txt`,
		]);
		expect(commit?.type === "platform" ? commit.diff : "").toContain(`+${MASKED}`);
		expect(commit?.type === "platform" ? commit.hash : "").toMatch(/^[0-9a-f]{40}$/);

		const raw = await eventuallyRaw(h, id);
		expect(raw).toContain(MASKED);
		const files: Record<string, string> = {
			总线上的事件: h.events.lines.join("\n"),
			"events.jsonl": raw,
			"pi-stderr.log": readFileSync(sessionFile(h, id, "pi-stderr.log"), "utf8"),
			"transcript.jsonl": readFileSync(sessionFile(h, id, "transcript.jsonl"), "utf8"),
			助手服务日志: h.logs.join("\n"),
		};
		for (const [name, text] of Object.entries(files)) {
			expect(text, name).not.toContain(KEY);
		}
		expect(files["pi-stderr.log"]).toContain(`warning: token ${MASKED}`);
		expect(files["transcript.jsonl"]).toContain(MASKED);
	}, 90_000);

	it("来源去重 A：只有模型值的会话：这一轮的配置文件里没有它", async () => {
		h = await start();
		const id = crypto.randomUUID();
		await h.prompt(id, { text: "hang" });
		await eventually(() => {
			if (!existsSync(sessionFile(h as Harness, id, "turn.json")))
				throw new Error("还没有配置文件");
		});
		expect(turnFile(h, id).secrets).toEqual([]);
		expect(readFileSync(sessionFile(h, id, "turn.json"), "utf8")).not.toContain(KEY);
		await h.abort(id, 1);
		await h.turnEnd(id, 1);
	}, 60_000);

	it("来源去重 B：先是模型值、后来的轮里同一个值又作为 secret 环境变量给的：配置文件里有它", async () => {
		h = await start();
		const id = crypto.randomUUID();
		await h.prompt(id, { text: "settle" });
		await h.turnEnd(id, 1);
		await h.prompt(id, { turn: 2, text: "hang", secret_env: { TURN_TOKEN: KEY } });
		await eventually(() => {
			if (!existsSync(sessionFile(h as Harness, id, "turn.json")))
				throw new Error("还没有配置文件");
		});
		expect(turnFile(h, id).secrets).toEqual([KEY]);
		await h.abort(id, 2);
		await h.turnEnd(id, 2);
	}, 60_000);

	it("来源去重 C：模型值和 secret 环境变量在同一轮给的：配置文件里有它（一份）", async () => {
		h = await start();
		const id = crypto.randomUUID();
		await h.prompt(id, { text: "hang", secret_env: { TURN_TOKEN: KEY } });
		await eventually(() => {
			if (!existsSync(sessionFile(h as Harness, id, "turn.json")))
				throw new Error("还没有配置文件");
		});
		expect(turnFile(h, id).secrets).toEqual([KEY]);
		await h.abort(id, 1);
		await h.turnEnd(id, 1);
	}, 60_000);
});

describe("两张表各自出错的后果", () => {
	let h: Harness | undefined;
	afterEach(async () => {
		vi.restoreAllMocks();
		await h?.close();
		h = undefined;
	});

	const start = () =>
		Harness.start({
			piArgv: FAKE_PI,
			hostEnv: {
				PATH: process.env.PATH,
				FAKE_MODEL_KEY: KEY,
				SFLY_ASSISTANT_SECRET: "s".repeat(32),
			},
		});

	it("会话的表出错：这一轮没有开始（开始失败），不起 pi，提示和日志里没有值，设置目录清掉", async () => {
		const add = Redactor.prototype.add;
		vi.spyOn(Redactor.prototype, "add").mockImplementation(function (
			this: Redactor,
			values: Iterable<string>,
			options?: { toExtension?: boolean },
		) {
			const list = [...values];
			if (options?.toExtension === false && list.includes(KEY)) throw new TypeError(`坏了 ${KEY}`);
			add.call(this, list, options);
		});
		h = await start();
		const id = crypto.randomUUID();
		await h.prompt(id, { text: "settle" });
		const end = await h.turnEnd(id, 1);
		expect(end.outcome).toBe("failed");
		expect(end.reason).toMatch(/^开始这一轮失败：没能准备好按值打码的模型密钥/);
		expect(spy.count).toBe(0);
		expect(h.sessions.activeProcesses).toBe(0);
		expect(h.events.lines.join("\n")).not.toContain(KEY);
		expect(h.logs.join("\n")).not.toContain(KEY);
		expect(h.logs.join("\n")).toContain("开始失败");
		const agents = join(h.dataDir, "agents");
		expect(existsSync(agents) ? readdirSync(agents) : []).toEqual([]);
		const tmpRoot = join(h.root, "tmp");
		expect(existsSync(tmpRoot) ? readdirSync(tmpRoot) : []).toEqual([]);
	}, 60_000);

	it("日志的表出错：只是原文不写进日志，这一轮照常开始，事件和 events.jsonl 照样打码", async () => {
		const add = Redactor.prototype.add;
		vi.spyOn(Redactor.prototype, "add").mockImplementation(function (
			this: Redactor,
			values: Iterable<string>,
			options?: { toExtension?: boolean },
		) {
			const list = [...values];
			if (options === undefined && list.includes(KEY)) throw new TypeError("打码器坏了");
			add.call(this, list, options);
		});
		h = await start();
		const id = crypto.randomUUID();
		await h.prompt(id, { text: `secret:${KEY}` });
		await h.turnEnd(id, 1);
		expect(spy.count).toBe(1);
		const events = h.events.of(id).map((r) => r.event);
		expect(events.find((e) => e.type === "assistant_message")).toMatchObject({
			text: `令牌是 ${MASKED} 。`,
		});
		expect(h.events.lines.join("\n")).not.toContain(KEY);
		expect(await eventuallyRaw(h, id)).not.toContain(KEY);
		const logs = h.logs.join("\n");
		expect(logs).not.toContain(KEY);
		expect(logs).not.toContain("bad key");
		expect(logs).toContain("按模型密钥的值打码准备失败（TypeError）");
		expect(logs).toContain("原文没有写进日志");
	}, 60_000);
});

/** pi 原始事件文件（写到 agent_settled 之后再读）。 */
async function eventuallyRaw(harness: Harness, id: string): Promise<string> {
	return harness.rawSettled(id);
}
