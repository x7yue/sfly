// 在测试进程里起一个助手服务：真的 SessionManager 和 HTTP 服务，pi 用真的（或假的，`piArgv`），
// 模型是 FakeModel，工作台是 FakeWorkbench。事件流由 {@link EventsClient} 收着。
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	AssistantStreamHeartbeat,
	type AssistantStreamHello,
	AssistantStreamRecord,
	type PromptCommandBody,
	type TurnEndEvent,
} from "@sfly/schema";
import type { z } from "zod";
import { buildExtension } from "../../scripts/build-extension.js";
import { type AgentClient, type AgentOptions, connectAgent } from "../../src/agent.js";
import { EventBus } from "../../src/bus.js";
import type { Clock } from "../../src/clock.js";
import { piPackage } from "../../src/launch.js";
import { ModelHealth, type Probe } from "../../src/model-health.js";
import { createAssistantServer } from "../../src/server.js";
import { SessionManager, type SessionManagerOptions } from "../../src/sessions.js";
import { eventually } from "./eventually.js";
import { FakeModel, modelsJson } from "./fake-model.js";
import { FakeWorkbench } from "./fake-workbench.js";

export const SECRET = "assistant-test-shared-secret-0123456789abcdef";
const repoRoot = resolve(import.meta.dirname, "../../../..");
export const skillsDir = join(repoRoot, "docs", "guide", "skills");

const extensionBundles = new Map<string, Promise<string>>();
/** 打包好的远程工具扩展（每个测试进程、每个入口打一次；`entry` 缺省是产品的入口）。 */
function extensionBundle(entry = ""): Promise<string> {
	let bundle = extensionBundles.get(entry);
	if (!bundle) {
		bundle = buildExtension(
			join(mkdtempSync(join(tmpdir(), "sfly-assistant-ext-")), "extension.mjs"),
			entry === "" ? undefined : entry,
		);
		extensionBundles.set(entry, bundle);
	}
	return bundle;
}

export interface HarnessOptions {
	piArgv?: string[];
	/** 换一个扩展入口（测试里往处理函数注入故障用）；缺省是产品的入口。 */
	extensionEntry?: string;
	limits?: SessionManagerOptions["limits"];
	maxProcesses?: number;
	killGraceMs?: number;
	/** 停止一轮时等 `agent_settled` 的时间、硬上限（测试里改短）。 */
	abortSettleMs?: number;
	stopWaitMs?: number;
	/** 一轮结束时的提交、开始前整理工作区的期限（测试里改短）。 */
	commitBudgetMs?: number;
	prepareBudgetMs?: number;
	/** 一轮开头在工作台上建 skill 目录的命令的超时（测试里改短）。 */
	skillSetupTimeoutMs?: number;
	/** 计时（手动推进的时钟，见 manual-clock.ts）。 */
	clock?: Clock;
	hostEnv?: NodeJS.ProcessEnv;
	heartbeatMs?: number;
	/** 助手服务连工作台时的期限（测试里改短）。 */
	agentDeadlines?: AgentOptions;
	/** 换掉助手服务拿到的工作台客户端的某几样（造工作台连接之外的错误）。 */
	wrapAgent?: (client: AgentClient) => AgentClient;
	/** 模型文件的内容；不给就是指向假模型的那份，`null` 是没有模型文件。 */
	modelsFile?: string | null;
	/** `SFLY_ASSISTANT_MODEL`，默认 `fake/fake`；`undefined` 是没设。 */
	selectedModel?: string | undefined;
	/** 不检查模型就绪状态（测试开始一轮之后才出的错：模型文件在检查之后才没了）。 */
	noModelGate?: boolean;
	/** 试连（测试里换成假的）；默认真的试连。 */
	probe?: Probe;
	/** 试连的间隔。 */
	probeIntervalMs?: number;
	/** 模型的计时（试连的定时器）；不给用真的时钟。 */
	modelClock?: Clock;
}

export class Harness {
	events!: EventsClient;
	/** 助手服务自己（不是扩展）开过、关过几个工作台的客户端：探工作台、写 skill 用完都要关。 */
	connections = { opened: 0, closed: 0 };

	private constructor(
		readonly root: string,
		readonly dataDir: string,
		readonly workdir: string,
		readonly model: FakeModel,
		readonly workbench: FakeWorkbench,
		public sessions: SessionManager,
		/** 起 SessionManager 用的选项：{@link restart} 照它再起一个。 */
		public managerOptions: SessionManagerOptions,
		public bus: EventBus,
		public server: Server,
		readonly url: string,
		/** 助手服务写的日志。 */
		readonly logs: string[],
		/** 模型的就绪状态（配没配好、连不连得上）。 */
		readonly modelHealth: ModelHealth,
	) {}

	static async start(options: HarnessOptions = {}): Promise<Harness> {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "sfly-assistant-")));
		const dataDir = join(root, "data");
		const workdir = join(root, "workbench", "work");
		const configDir = join(root, "config");
		for (const dir of [dataDir, workdir, configDir]) mkdirSync(dir, { recursive: true });
		const model = await FakeModel.start();
		const workbench = await FakeWorkbench.start();
		const modelsFile = join(configDir, "models.json");
		if (options.modelsFile !== null)
			writeFileSync(modelsFile, options.modelsFile ?? modelsJson(model));
		const hostEnv = options.hostEnv ?? {
			PATH: process.env.PATH,
			FAKE_MODEL_KEY: "fake-key",
			SFLY_ASSISTANT_SECRET: SECRET,
			UNRELATED: "not-for-pi",
		};
		const selectedModel = "selectedModel" in options ? options.selectedModel : "fake/fake";
		const logs: string[] = [];
		const modelHealth = new ModelHealth({
			modelsFile,
			model: selectedModel,
			env: hostEnv,
			clock: options.modelClock,
			probe: options.probe,
			intervalMs: options.probeIntervalMs,
			log: (message) => logs.push(message),
		});
		const counts = { opened: 0, closed: 0 };
		const bus = new EventBus();
		const managerOptions: SessionManagerOptions = {
			dataDir,
			modelsFile,
			model: selectedModel,
			piArgv: options.piArgv ?? [process.execPath, piPackage().cli],
			extension: await extensionBundle(options.extensionEntry),
			skillsDir,
			hostEnv,
			bus,
			...(options.noModelGate ? {} : { modelGate: () => modelHealth.gate() }),
			connect: (address, ticket, log) => {
				const connected = connectAgent(address, { ...options.agentDeadlines, ticket, log });
				const client = options.wrapAgent ? options.wrapAgent(connected) : connected;
				counts.opened += 1;
				return {
					...client,
					close: () => {
						counts.closed += 1;
						client.close();
					},
				};
			},
			log: (message) => logs.push(message),
			limits: options.limits,
			maxProcesses: options.maxProcesses,
			killGraceMs: options.killGraceMs,
			abortSettleMs: options.abortSettleMs,
			stopWaitMs: options.stopWaitMs,
			commitBudgetMs: options.commitBudgetMs,
			prepareBudgetMs: options.prepareBudgetMs,
			skillSetupTimeoutMs: options.skillSetupTimeoutMs,
			clock: options.clock,
			tmpRoot: join(root, "tmp"),
		};
		const sessions = new SessionManager(managerOptions);
		const server = createAssistantServer({
			secret: SECRET,
			bus,
			sessions,
			versions: { assistant: "0.0.0-test", pi: piPackage().version },
			model: () => modelHealth.snapshot(),
			log: (message) => logs.push(message),
			heartbeatMs: options.heartbeatMs,
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const harness = new Harness(
			root,
			dataDir,
			workdir,
			model,
			workbench,
			sessions,
			managerOptions,
			bus,
			server,
			url,
			logs,
			modelHealth,
		);
		modelHealth.start();
		harness.events = await EventsClient.connect(url);
		// 计数从启动时就开始：和 SessionManager 用的是同一个对象。
		harness.connections = counts;
		return harness;
	}

	/**
	 * 助手服务重启：旧的 SessionManager 退出（在做的一轮以 `interrupted` 结束，不提交），照同样的选项起一个新的（数据目录、工作台、
	 * 事件总线都是原来的，内存里的状态没有了）。只能直接对 `sessions` 发命令（HTTP 服务还指着旧的）。
	 */
	async restart(): Promise<SessionManager> {
		await this.sessions.shutdown();
		this.sessions = new SessionManager(this.managerOptions);
		return this.sessions;
	}

	/**
	 * 助手服务**被杀掉再起来**（容器重启，#545）：先断开所有连接、关掉 HTTP 服务（所以旧的会话管理器收尾时发的事件到不了任何人，
	 * 和 SIGKILL 一样），再换一个新的事件总线（新纪元，序号从头数）、新的会话管理器，在**原来的端口**上重新监听；数据目录、工作台、
	 * 模型是原来的（pi 的会话文件还在卷上）。`events`（Harness 自己连着的那条事件流）跟着断了，要看新纪元的事件用 {@link reconnectEvents}。
	 */
	async restartService(): Promise<void> {
		const port = Number(new URL(this.url).port);
		this.events.close();
		this.server.closeAllConnections();
		await new Promise<void>((done) => this.server.close(() => done()));
		await this.sessions.shutdown();
		this.bus = new EventBus();
		this.managerOptions = { ...this.managerOptions, bus: this.bus };
		this.sessions = new SessionManager(this.managerOptions);
		this.server = createAssistantServer({
			secret: SECRET,
			bus: this.bus,
			sessions: this.sessions,
			versions: { assistant: "0.0.0-test", pi: piPackage().version },
			model: () => this.modelHealth.snapshot(),
			log: (message) => this.logs.push(message),
		});
		await new Promise<void>((done) => this.server.listen(port, "127.0.0.1", done));
	}

	/** 重新连上事件流（新纪元的）。 */
	async reconnectEvents(): Promise<void> {
		this.events = await EventsClient.connect(this.url);
	}

	prompt(
		sessionId: string,
		overrides: Partial<PromptCommandBody> = {},
		secret: string = SECRET,
	): Promise<Response> {
		const body: PromptCommandBody = {
			turn: 1,
			message_id: crypto.randomUUID(),
			text: "你好",
			session: { title: "测试", created_by: "tester" },
			workbench: {
				name: "fake-workbench",
				address: this.workbench.address,
				workdir: this.workdir,
				ticket: "test-ticket",
			},
			env: { SFLY_LOGIN_NAME: "tester", AI_AGENT: "pi" },
			secret_env: {},
			...overrides,
		};
		return fetch(`${this.url}/sessions/${sessionId}/prompt`, {
			method: "POST",
			headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	/** 结束第 `turn` 轮（默认第 1 轮）。 */
	abort(sessionId: string, turn = 1): Promise<Response> {
		return fetch(`${this.url}/sessions/${sessionId}/abort`, {
			method: "POST",
			headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
			body: JSON.stringify({ turn }),
		});
	}

	/** 插话：对第 `turn` 轮说 `text`（`message_id` 不给时新生成一个）。 */
	steer(
		sessionId: string,
		text: string,
		turn = 1,
		messageId: string = crypto.randomUUID(),
	): Promise<Response> {
		return fetch(`${this.url}/sessions/${sessionId}/steer`, {
			method: "POST",
			headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
			body: JSON.stringify({ turn, message_id: messageId, text }),
		});
	}

	/** 结束会话（没有请求体）。 */
	end(sessionId: string): Promise<Response> {
		return fetch(`${this.url}/sessions/${sessionId}/end`, {
			method: "POST",
			headers: { authorization: `Bearer ${SECRET}` },
		});
	}

	/**
	 * 等这个会话的 pi 原始事件（`events.jsonl`）写到这一轮的 `agent_settled`：它是异步写的，`turn_end` 不等它落盘（#684），
	 * 一轮结束的那一刻文件里可能还缺最后几条。只用于以 `agent_settled` 结束的一轮（真的 pi 在它之后不再写这一轮的东西）。
	 */
	async rawSettled(sessionId: string, timeoutMs = 10_000): Promise<string> {
		const path = join(this.dataDir, "sessions", sessionId, "events.jsonl");
		let text = "";
		await eventually(() => {
			text = existsSync(path) ? readFileSync(path, "utf8") : "";
			const last = text.trimEnd().split("\n").at(-1) ?? "";
			if (!text.endsWith("\n") || !last.includes('"type":"agent_settled"')) {
				throw new Error("events.jsonl 还没写到 agent_settled");
			}
		}, timeoutMs);
		return text;
	}

	/** 等这个会话的第 `turn` 轮结束，返回 `turn_end`。 */
	async turnEnd(
		sessionId: string,
		turn = 1,
		timeoutMs = 60_000,
	): Promise<z.infer<typeof TurnEndEvent>> {
		let found: z.infer<typeof TurnEndEvent> | undefined;
		await eventually(() => {
			const record = this.events
				.of(sessionId)
				.find((r) => r.turn === turn && r.event.type === "turn_end");
			if (!record || record.event.type !== "turn_end") throw new Error(`第 ${turn} 轮还没有结束`);
			found = record.event;
		}, timeoutMs);
		return found as z.infer<typeof TurnEndEvent>;
	}

	async close(): Promise<void> {
		this.modelHealth.close();
		this.events.close();
		await this.sessions.shutdown();
		this.server.closeAllConnections();
		await new Promise<void>((done) => this.server.close(() => done()));
		await this.model.close();
		await this.workbench.close();
		rmSync(this.root, { recursive: true, force: true });
	}
}

/** `GET /events` 的客户端：收下每一行（经协议的 schema 检查）。 */
export class EventsClient {
	hello: AssistantStreamHello | undefined;
	/** 收到的心跳行数。 */
	heartbeats = 0;
	readonly records: AssistantStreamRecord[] = [];
	readonly lines: string[] = [];

	private constructor(private readonly controller: AbortController) {}

	static async connect(url: string, secret = SECRET): Promise<EventsClient> {
		const controller = new AbortController();
		const client = new EventsClient(controller);
		const res = await fetch(`${url}/events`, {
			headers: { authorization: `Bearer ${secret}` },
			signal: controller.signal,
		});
		if (!res.ok || !res.body) throw new Error(`事件流 ${res.status}`);
		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let pending = "";
		void (async () => {
			try {
				while (true) {
					const { value, done } = await reader.read();
					if (done) return;
					pending += decoder.decode(value, { stream: true });
					const lines = pending.split("\n");
					pending = lines.pop() ?? "";
					for (const line of lines) client.#take(line);
				}
			} catch {
				// 关掉了
			}
		})();
		await eventually(() => {
			if (!client.hello) throw new Error("还没有 hello");
		});
		return client;
	}

	#take(line: string): void {
		this.lines.push(line);
		const json = JSON.parse(line) as { type?: string };
		if (json.type === "hello") {
			this.hello = json as AssistantStreamHello;
			return;
		}
		if (json.type === "heartbeat") {
			AssistantStreamHeartbeat.parse(json);
			this.heartbeats += 1;
			return;
		}
		this.records.push(AssistantStreamRecord.parse(json));
	}

	of(sessionId: string): AssistantStreamRecord[] {
		return this.records.filter((r) => r.session_id === sessionId);
	}

	close(): void {
		this.controller.abort();
	}
}
