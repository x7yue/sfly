// 真 pi 的压缩和消息用例共用的辅助：上游假服务、模型文件的几种写法、会话文件的读取。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import {
	createServer,
	type IncomingHttpHeaders,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { eventually } from "./eventually.js";
import { HDR, KEY } from "./ext/values.js";
import { Harness, SECRET as SERVICE_SECRET } from "./harness.js";
import { type LeakReport, leakReport } from "./output-scan.js";

export { HDR, KEY, MARK } from "./ext/values.js";

/** 上游收到的一个请求。 */
export interface UpstreamRequest {
	headers: IncomingHttpHeaders;
	body: { messages: Array<{ role: string; content: unknown; tool_call_id?: string }> };
	/** 摘要请求，还是普通的对话请求。 */
	kind: "summary" | "normal";
}

/** 上游对一个请求的回复。 */
export type Reply =
	| { status: number; body: string }
	| { text: string; usage?: number }
	| {
			tools: Array<{ id: string; name: string; args: Record<string, unknown> }>;
			usage?: number;
	  };

const SUMMARY_MARKER = "context summarization assistant";
const OVERFLOW_BODY = JSON.stringify({
	error: {
		message:
			"This model's maximum context length is 128000 tokens. However, you requested 140000 tokens (140000 in the messages). Please reduce the length of the messages.",
		code: "context_length_exceeded",
	},
});

/** 上游接口的协议名、pi 的原始事件文件名和标准错误文件名。 */
const WIRE_API = ["open", "ai-completions"].join("");
const EVENT_FILE = ["events", "jsonl"].join(".");
const STDERR_FILE = ["pi", "stderr.log"].join("-");

/** 上游假服务：流式接口，记录每个请求的头和体。 */
export class Upstream {
	readonly requests: UpstreamRequest[] = [];
	/** 普通回复里报告的输入 token 数（决定压缩什么时候触发）。 */
	usage = 120_000;
	/** 摘要请求的回复文字。 */
	summaryText = "## Goal\n目标\n## Done\n无";
	/** 摘要请求要失败时的回复。 */
	summaryFailure: { status: number; body: string } | undefined;
	/** 第几个普通请求（从 0 起）回上下文过长的错误。 */
	overflowAt = -1;
	/** 按请求决定回复；返回 `undefined` 时走默认。 */
	respond: ((request: UpstreamRequest, normalIndex: number) => Reply | undefined) | undefined;
	private normalCount = 0;

	private constructor(
		private readonly server: Server,
		readonly port: number,
	) {}

	static async start(): Promise<Upstream> {
		const server = createServer();
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const upstream = new Upstream(server, (server.address() as AddressInfo).port);
		server.on("request", async (req, res) => {
			if (req.method === "GET") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ object: "list", data: [{ id: "fake", object: "model" }] }));
				return;
			}
			let text = "";
			for await (const chunk of req) text += chunk;
			const body = JSON.parse(text) as UpstreamRequest["body"];
			const kind = JSON.stringify(body.messages[0] ?? "").includes(SUMMARY_MARKER)
				? "summary"
				: "normal";
			const request: UpstreamRequest = { headers: req.headers, body, kind };
			upstream.requests.push(request);
			const normalIndex = kind === "normal" ? upstream.normalCount++ : -1;
			upstream.#send(res, upstream.#reply(request, normalIndex));
		});
		return upstream;
	}

	get baseUrl(): string {
		return `http://127.0.0.1:${this.port}/v1`;
	}

	get summaries(): UpstreamRequest[] {
		return this.requests.filter((r) => r.kind === "summary");
	}

	get normals(): UpstreamRequest[] {
		return this.requests.filter((r) => r.kind === "normal");
	}

	async close(): Promise<void> {
		this.server.closeAllConnections();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}

	#reply(request: UpstreamRequest, normalIndex: number): Reply {
		const custom = this.respond?.(request, normalIndex);
		if (custom) return custom;
		if (request.kind === "summary") {
			return this.summaryFailure ?? { text: this.summaryText };
		}
		if (normalIndex === this.overflowAt) return { status: 400, body: OVERFLOW_BODY };
		return { text: "好的。", usage: this.usage };
	}

	#send(res: ServerResponse, reply: Reply): void {
		if ("status" in reply) {
			res.writeHead(reply.status, { "content-type": "application/json" });
			res.end(reply.body);
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
		const base = { id: "f", object: "chat.completion.chunk", created: 0, model: "fake" };
		const promptTokens = reply.usage ?? 100;
		const usage = {
			prompt_tokens: promptTokens,
			completion_tokens: 10,
			total_tokens: promptTokens + 10,
		};
		const write = (chunk: unknown) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
		if ("tools" in reply) {
			const calls = reply.tools.map((tool, index) => ({
				index,
				id: tool.id,
				type: "function",
				function: { name: tool.name, arguments: JSON.stringify(tool.args) },
			}));
			write({
				...base,
				choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: calls } }],
			});
			write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage });
		} else {
			write({
				...base,
				choices: [{ index: 0, delta: { role: "assistant", content: reply.text } }],
			});
			write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage });
		}
		res.end("data: [DONE]\n\n");
	}
}

/** 模型文件里凭据的几种写法，和推理模型、虚拟模型。 */
type Variant = "env" | "literal" | "header" | "reasoning" | "virtual";

/** 指向上游的模型文件。 */
function modelsFile(baseUrl: string, variant: Variant): string {
	const model: Record<string, unknown> = {
		id: "fake",
		name: "fake",
		reasoning: variant === "reasoning",
		input: ["text"],
		contextWindow: 128000,
		maxTokens: 8192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const provider: Record<string, unknown> = {
		name: "f",
		baseUrl,
		api: variant === "virtual" ? "pi-virtual" : WIRE_API,
		apiKey: "$FAKE_MODEL_KEY",
		models: [model],
	};
	if (variant === "env" || variant === "reasoning") provider.headers = { "X-Extra": "$EXTRA_HDR" };
	if (variant === "literal") provider.apiKey = KEY;
	if (variant === "header") {
		provider.apiKey = "unused";
		provider.headers = { Authorization: "Bearer $FAKE_MODEL_KEY" };
	}
	return JSON.stringify({ providers: { fake: provider } });
}

/** 起 Harness 用的环境：模型密钥和自定义请求头的值经环境变量给 pi。 */
function hostEnv(values: { key: string; header: string } = { key: KEY, header: HDR }) {
	return {
		PATH: process.env.PATH,
		FAKE_MODEL_KEY: values.key,
		EXTRA_HDR: values.header,
		SFLY_ASSISTANT_SECRET: SERVICE_SECRET,
		UNRELATED: "x",
	};
}

/** 每一轮发的长消息：不断累积，直到上下文超过压缩的阈值。 */
const longText = (n: number): string =>
	`第${n}段材料：${"alpha beta gamma delta epsilon zeta eta theta iota kappa ".repeat(340)}`;

const readText = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");

/** 目录下全部文件（相对路径）。 */
function filesUnder(dir: string, base = ""): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? filesUnder(path, `${base}${name}/`) : [`${base}${name}`];
	});
}

/** pi 写的会话文件的条目。 */
export interface Entry {
	type: string;
	id?: string;
	[key: string]: unknown;
}

/** 消息条目里的消息。 */
export function messageOf(entry: Entry): Record<string, unknown> {
	return (entry.message ?? {}) as Record<string, unknown>;
}

/** pi 的会话文件：会话目录里第一行是会话头的 `.jsonl` 文件。 */
function sessionFiles(sessionDir: string): string[] {
	return filesUnder(sessionDir).filter((file) => {
		if (!file.endsWith(".jsonl")) return false;
		const first = readText(join(sessionDir, file)).split("\n", 1)[0] ?? "";
		try {
			return (JSON.parse(first) as { type?: string }).type === "session";
		} catch {
			return false;
		}
	});
}

/** 会话文件的原文（全部会话文件拼起来）。 */
function sessionText(dataDir: string, id: string): string {
	const dir = join(dataDir, "sessions", id);
	return sessionFiles(dir)
		.map((file) => readText(join(dir, file)))
		.join("\n");
}

/** 会话文件的全部条目。 */
function sessionEntries(dataDir: string, id: string): Entry[] {
	return sessionText(dataDir, id)
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Entry);
}

/** 会话目录下某个文件的原文。 */
function sessionFile(dataDir: string, id: string, name: string): string {
	return readText(join(dataDir, "sessions", id, name));
}

/** 会话目录里有没有这个名字的子目录。 */
function hasEntry(dataDir: string, id: string, suffix: string): boolean {
	const dir = join(dataDir, "sessions", id);
	return existsSync(dir) && readdirSync(dir).some((name) => name.endsWith(suffix));
}

/** 条目里全部字符串叶子的路径（数组下标写成 `[]`）。 */
export function leafPaths(entries: readonly Entry[], label: (entry: Entry) => string): string[] {
	const paths = new Set<string>();
	const walk = (value: unknown, path: string): void => {
		if (Array.isArray(value)) {
			for (const item of value) walk(item, `${path}[]`);
			return;
		}
		if (value !== null && typeof value === "object") {
			for (const [key, item] of Object.entries(value))
				walk(item, path === "" ? key : `${path}.${key}`);
			return;
		}
		if (typeof value === "string") paths.add(path);
	};
	for (const entry of entries) walk(entry, label(entry));
	return [...paths].sort();
}

/** pi 写的原始事件文件里 `agent_settled` 的行数。 */
function settledCount(dataDir: string, id: string): number {
	return sessionFile(dataDir, id, EVENT_FILE)
		.split("\n")
		.filter((line) => line.includes('"type":"agent_settled"')).length;
}

/** 等 pi 的事件文件里 `agent_settled` 的行数到 `count`。 */
async function settled(h: Harness, id: string, count: number): Promise<void> {
	await eventually(() => {
		if (settledCount(h.dataDir, id) < count) throw new Error("O2");
	}, 20_000);
}

/** 一次运行的要求。 */
export interface RunSpec {
	variant: Variant;
	/** 换掉的扩展入口；缺省是产品的。 */
	extensionEntry?: string;
	/** 不经模型门。 */
	noGate?: boolean;
	/** 起上游之后、发第一句之前的设置。 */
	configure?: (upstream: Upstream, harness: Harness) => void;
	/** 第 n 轮发的话（从 1 起）。 */
	text?: (turn: number) => string;
	/** 最多发几轮。 */
	maxTurns: number;
	/** 会话文件里出现压缩条目就不再发。 */
	untilCompaction?: boolean;
	/** 每一轮之后不等 `agent_settled`（进程会在轮里退出的用例）。 */
	noSettle?: boolean;
	/** 轮次发完之后再发一条会话树命令，等它做完。 */
	treeCommand?: boolean;
	/** 结束前关掉 pi 再在同一会话里发一轮，记下这一轮发给上游的第一个请求。 */
	restart?: boolean;
	/** secret 值（缺省：模型密钥和自定义请求头的值）。 */
	values?: readonly string[];
	/** 本用例注入的异常原文片段。 */
	rawErrors?: readonly string[];
	/** 环境里的值（缺省：{@link KEY}、{@link HDR}）。 */
	env?: { key: string; header: string };
}

/** 一轮的结束。 */
type TurnEndEvent = Awaited<ReturnType<Harness["turnEnd"]>>;

/** 一次运行收集到的全部结果（pi 都退出之后读的）。 */
export interface RunResult {
	id: string;
	turns: TurnEndEvent[];
	entries: Entry[];
	text: string;
	stderr: string;
	rawEvents: string;
	requests: UpstreamRequest[];
	summaries: UpstreamRequest[];
	normals: UpstreamRequest[];
	restarted?: { end: TurnEndEvent; first: UpstreamRequest | undefined };
	report: LeakReport;
	hasBroken: boolean;
	workbenchCommands: string[][];
	logs: string[];
	/** 发给用户的 `notice` 事件（重启前后的）。 */
	notices: unknown[];
}

/** 起 Harness 和上游，按要求发若干轮，关掉 pi 之后收集结果。 */
export async function runScenario(spec: RunSpec): Promise<RunResult> {
	const upstream = await Upstream.start();
	let h: Harness | undefined;
	try {
		h = await Harness.start({
			modelsFile: modelsFile(upstream.baseUrl, spec.variant),
			hostEnv: hostEnv(spec.env),
			...(spec.noGate ? { noModelGate: true } : {}),
			...(spec.extensionEntry ? { extensionEntry: spec.extensionEntry } : {}),
		});
		spec.configure?.(upstream, h);
		const id = crypto.randomUUID();
		const turns: TurnEndEvent[] = [];
		const prompt = async (turn: number): Promise<TurnEndEvent> => {
			await h?.prompt(id, { turn, text: spec.text?.(turn) ?? longText(turn) });
			const end = await (h as Harness).turnEnd(id, turn, 90_000);
			if (spec.noSettle) await new Promise((resolve) => setTimeout(resolve, 1000));
			else await settled(h as Harness, id, turn);
			return end;
		};
		let sent = 0;
		while (sent < spec.maxTurns) {
			if (spec.untilCompaction && sessionEntries((h as Harness).dataDir, id).some(isCompaction))
				break;
			sent += 1;
			turns.push(await prompt(sent));
		}
		if (spec.treeCommand) {
			await h.prompt(id, { turn: sent + 1, text: "/tree-command" });
			await eventually(() => {
				const done = sessionEntries((h as Harness).dataDir, id).some(
					(e) => e.type === "custom" && e.customType === "tree-command-done",
				);
				if (!done) throw new Error("O3");
			}, 30_000);
		}
		let restarted: RunResult["restarted"];
		let noticesBefore: unknown[] = [];
		if (spec.restart) {
			noticesBefore = h.events
				.of(id)
				.map((r) => r.event)
				.filter((event) => event.type === "notice");
			await h.restartService();
			await h.reconnectEvents();
			const before = upstream.requests.length;
			sent += 1;
			const end = await prompt(sent);
			restarted = {
				end,
				first: upstream.requests.slice(before).find((r) => r.kind === "normal"),
			};
		}
		const values = spec.values ?? [spec.env?.key ?? KEY, spec.env?.header ?? HDR];
		const report = await leakReport({
			h,
			id,
			values,
			turnEnds: [...turns, ...(restarted ? [restarted.end] : [])].map((t) => JSON.stringify(t)),
			bodies: upstream.normals.slice(1).map((r) => JSON.stringify(r.body)),
			rawErrors: spec.rawErrors,
		});
		return {
			id,
			turns,
			entries: sessionEntries(h.dataDir, id),
			text: sessionText(h.dataDir, id),
			stderr: sessionFile(h.dataDir, id, STDERR_FILE),
			rawEvents: sessionFile(h.dataDir, id, EVENT_FILE),
			requests: [...upstream.requests],
			summaries: upstream.summaries,
			normals: upstream.normals,
			restarted,
			report,
			hasBroken: hasEntry(h.dataDir, id, ".broken"),
			workbenchCommands: h.workbench.runs.map((run) => run.argv),
			logs: [...h.logs],
			notices: [
				...noticesBefore,
				...h.events
					.of(id)
					.map((r) => r.event)
					.filter((event) => event.type === "notice"),
			],
		};
	} finally {
		await h?.close();
		await upstream.close();
	}
}

/** 条目是压缩。 */
export const isCompaction = (entry: Entry): boolean => entry.type === "compaction";

/** 会话文件里不是 `message` 的条目允许出现的字符串叶子路径。 */
const NON_MESSAGE_LEAVES: readonly string[] = [
	"compaction.firstKeptEntryId",
	"compaction.id",
	"compaction.parentId",
	"compaction.summary",
	"compaction.timestamp",
	"compaction.type",
	"model_change.id",
	"model_change.modelId",
	"model_change.provider",
	"model_change.timestamp",
	"model_change.type",
	"session.cwd",
	"session.id",
	"session.timestamp",
	"session.type",
	"thinking_level_change.id",
	"thinking_level_change.parentId",
	"thinking_level_change.thinkingLevel",
	"thinking_level_change.timestamp",
	"thinking_level_change.type",
];

/** 系统提示快照：整段不经处理，下面的叶子路径不逐个登记。 */
const SYSTEM_SNAPSHOT = "compaction.systemMessage.";

/** 这个路径是登记过的。 */
export const isListedLeaf = (path: string): boolean =>
	NON_MESSAGE_LEAVES.includes(path) || path.startsWith(SYSTEM_SNAPSHOT);

/** 不是 `message` 的条目里的字符串叶子路径。 */
export function nonMessageLeaves(entries: readonly Entry[]): string[] {
	return leafPaths(
		entries.filter((entry) => entry.type !== "message"),
		(entry) => entry.type,
	);
}
