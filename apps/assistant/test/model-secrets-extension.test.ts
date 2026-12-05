// 远程工具扩展里模型密钥的值按值打码：加载时读一次模型文件（model-snapshot），命令输出、读到的文件、传到工作台的完整输出
// 交给 pi 之前都按值打码；这些值只用来打码，不写进这一轮的配置文件。
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectAgent } from "../src/agent.js";
import type { TurnConfig } from "../src/turn-config.js";
import { eventually } from "./support/eventually.js";
import { modelsJson } from "./support/fake-model.js";
import { FakeWorkbench } from "./support/fake-workbench.js";
import { Harness } from "./support/harness.js";

// 模型文件被读了几次（只记这个测试关心的文件名）。
const reads = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
			if (typeof args[0] === "string") reads.paths.push(args[0]);
			return actual.readFileSync(...args);
		}) as typeof actual.readFileSync,
	};
});

const { createRemoteTools, readOps } = await import("../src/extension/extension.js");
const { modelSnapshot } = await import("../src/extension/model-snapshot.js");

// biome-ignore lint/suspicious/noExplicitAny: 测试里按名字取注册的工具，参数各不相同。
type AnyTool = ToolDefinition<any, any, any>;

const FAKE_PI = [process.execPath, join(import.meta.dirname, "support", "fake-pi.mjs")];
const KEY = "sekret-value-0123";
const MASKED = "******";

let workbench: FakeWorkbench;
let root: string;
let workdir: string;
let config: TurnConfig;
const scratch: string[] = [];

beforeAll(async () => {
	workbench = await FakeWorkbench.start();
});
afterAll(async () => {
	await workbench.close();
});
beforeEach(() => {
	reads.paths.length = 0;
	root = realpathSync(mkdtempSync(join(tmpdir(), "sfly-ext-model-")));
	workdir = join(root, "work");
	mkdirSync(workdir);
	workbench.writes.length = 0;
	workbench.runs.length = 0;
	config = {
		address: workbench.address,
		ticket: "turn-ticket",
		workdir,
		env: { SFLY_LOGIN_NAME: "tester" },
		defaultTimeoutSeconds: 30,
		secrets: [],
	};
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
	for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 一个放着模型文件的 pi 配置目录。 */
function agentDir(modelsText: string | undefined): string {
	const dir = mkdtempSync(join(tmpdir(), "sfly-agent-dir-"));
	scratch.push(dir);
	if (modelsText !== undefined) writeFileSync(join(dir, "models.json"), modelsText);
	return dir;
}

const provider = (extra: Record<string, unknown>): string =>
	JSON.stringify({ providers: { p: { models: [{ id: "m" }], ...extra } } });

/** 注册扩展，返回按名字取工具的函数。 */
function register(deps: { modelSecrets?: string[] }): (name: string) => AnyTool {
	const tools = new Map<string, AnyTool>();
	const pi = {
		registerTool: (tool: AnyTool) => tools.set(tool.name, tool),
		on: () => {},
	} as unknown as ExtensionAPI;
	createRemoteTools(pi, { config: () => config, connect: connectAgent, ...deps });
	return (name) => tools.get(name) as AnyTool;
}

async function call(tool: AnyTool, params: Record<string, unknown>) {
	const result = await tool.execute("call-1", params, undefined, undefined, {
		cwd: "/local/cwd",
	} as never);
	const text = result.content.map((c: { type: string; text?: string }) => c.text ?? "").join("");
	return { text, result };
}

// ---------------------------------------------------------------------------
// 加载时读模型文件
// ---------------------------------------------------------------------------

describe("读模型文件取值", () => {
	it("模型快照 A：没有配置目录、目录里没有模型文件、读不了：都是空", () => {
		expect(modelSnapshot({})).toEqual([]);
		expect(modelSnapshot({ PI_CODING_AGENT_DIR: agentDir(undefined) })).toEqual([]);
		expect(modelSnapshot({ PI_CODING_AGENT_DIR: join(tmpdir(), "sfly-no-such-dir-751") })).toEqual(
			[],
		);
		expect(modelSnapshot({ PI_CODING_AGENT_DIR: agentDir("{不是 JSON") })).toEqual([]);
	});

	it("模型快照 B：取会话那张表的值，助手服务自己的配置不要", () => {
		const dir = agentDir(
			provider({
				apiKey: "Bearer $KEY_A",
				headers: {
					"x-api-key": "$KEY_B",
					"x-short": "$SHORT_V",
					"x-long": "$LONG_V",
					"x-host": "$SFLY_ASSISTANT_SECRET",
				},
			}),
		);
		const values = modelSnapshot({
			PI_CODING_AGENT_DIR: dir,
			KEY_A: "key-a-value",
			KEY_B: "key-b",
			SHORT_V: "short",
			LONG_V: "long-header-value",
			SFLY_ASSISTANT_SECRET: "s".repeat(32),
		});
		expect(values).toEqual(
			expect.arrayContaining(["key-a-value", "Bearer key-a-value", "key-b", "long-header-value"]),
		);
		expect(values).not.toContain("short");
		expect(values).not.toContain("s".repeat(32));
	});

	it("模型快照 C：每次调用只读一次模型文件", () => {
		const dir = agentDir(provider({ apiKey: "$KEY_A" }));
		reads.paths.length = 0;
		modelSnapshot({ PI_CODING_AGENT_DIR: dir, KEY_A: "key-a-value" });
		expect(reads.paths.filter((p) => p === join(dir, "models.json"))).toHaveLength(1);
	});
});

// ---------------------------------------------------------------------------
// 工具输出
// ---------------------------------------------------------------------------

describe("注入的模型值在源头打码", () => {
	it("模型值打码 A：命令的输出（值被拆在两块里）", async () => {
		const tool = register({ modelSecrets: [KEY] })("bash");
		const { text } = await call(tool, {
			command: "printf 'a sekret-'; sleep 0.3; printf 'value-0123 b'",
		});
		expect(text).toBe(`a ${MASKED} b`);
	});

	it("模型值打码 B：读到的文件、按块读的文件、整份读的文件", async () => {
		const get = register({ modelSecrets: [KEY] });
		writeFileSync(join(workdir, "s.txt"), `token=${KEY}\n`);
		const read = await call(get("read"), { path: "s.txt" });
		expect(read.text).toContain(`token=${MASKED}`);
		expect(read.text).not.toContain(KEY);
		const ops = readOps(
			() => connectAgent(workbench.address),
			() => config,
			[KEY],
		);
		expect(Buffer.from(await ops.readFile(join(workdir, "s.txt"))).toString()).toBe(
			`token=${MASKED}\n`,
		);
		let streamed = "";
		for await (const chunk of ops.createReadStream?.(join(workdir, "s.txt"), {}) ?? []) {
			streamed += Buffer.from(chunk).toString();
		}
		expect(streamed).toBe(`token=${MASKED}\n`);
	});

	it("模型值打码 C：编辑工具的差异里没有明文，磁盘上的文件原样", async () => {
		const get = register({ modelSecrets: [KEY] });
		writeFileSync(join(workdir, "e.txt"), `a\ntoken=${KEY}\nb\n`);
		const edit = await call(get("edit"), {
			path: "e.txt",
			edits: [{ oldText: "b", newText: "c" }],
		});
		expect(JSON.stringify(edit.result)).not.toContain(KEY);
		expect(readFileSync(join(workdir, "e.txt"), "utf8")).toBe(`a\ntoken=${KEY}\nc\n`);
	});

	it("模型值打码 D：很长的输出分成多块、结果被截断：交给 pi 的文字和传到工作台的完整输出里都没有明文", async () => {
		const tool = register({ modelSecrets: [KEY] })("bash");
		const { text, result } = await call(tool, {
			command: "seq 1 4000; printf 'sekret-'; sleep 0.3; printf 'value-0123\\n'; seq 1 10",
			timeout: 30,
		});
		expect(text).not.toContain(KEY);
		const full = (result.details as { fullOutputPath?: string } | undefined)?.fullOutputPath;
		expect(full).toBeDefined();
		const uploaded = workbench.writes.find((w) => w.path === full);
		expect(uploaded).toBeDefined();
		const content = (uploaded as { content: Buffer }).content.toString();
		expect(content).not.toContain(KEY);
		expect(content).toContain(MASKED);
		expect(readFileSync(full as string, "utf8")).not.toContain(KEY);
		rmSync(full as string, { force: true });
	}, 60_000);

	it("模型值打码 E：这一轮配置里的 secret 环境变量的值也照样打码，两种值同时在", async () => {
		config = { ...config, secrets: ["turn-secret-value"] };
		const tool = register({ modelSecrets: [KEY] })("bash");
		const { text } = await call(tool, { command: `echo ${KEY} turn-secret-value` });
		expect(text.trim()).toBe(`${MASKED} ${MASKED}`);
	});

	it("模型值打码 F：没有注入的值时，输出不受影响", async () => {
		const tool = register({})("bash");
		const { text } = await call(tool, { command: `echo ${KEY}` });
		expect(text.trim()).toBe(KEY);
	});
});

describe("默认从配置目录读", () => {
	it("模型快照 D：加载时读一次：之后模型文件换了，已读到的值照样打码，新的不管", async () => {
		const dir = agentDir(provider({ apiKey: "$KEY_A" }));
		vi.stubEnv("PI_CODING_AGENT_DIR", dir);
		vi.stubEnv("KEY_A", "key-a-first-value");
		vi.stubEnv("KEY_B", "key-b-later-value");
		const tool = register({})("bash");
		writeFileSync(join(dir, "models.json"), provider({ apiKey: "$KEY_B" }));
		const { text } = await call(tool, {
			command: "echo key-a-first-value key-b-later-value",
		});
		expect(text.trim()).toBe(`${MASKED} key-b-later-value`);
	});

	it("模型快照 E：没有配置目录时没有额外的值", async () => {
		vi.stubEnv("PI_CODING_AGENT_DIR", "");
		const tool = register({})("bash");
		const { text } = await call(tool, { command: "echo plain-text" });
		expect(text.trim()).toBe("plain-text");
	});
});

// ---------------------------------------------------------------------------
// 这一轮的配置文件
// ---------------------------------------------------------------------------

describe("这一轮的配置文件里没有模型值", () => {
	let h: Harness | undefined;
	afterEach(async () => {
		await h?.close();
		h = undefined;
	});

	it("配置文件 A：只有 secret 环境变量的值，没有模型文件里引用的值", async () => {
		const modelValue = "model-only-value-91";
		const turnValue = "turn-secret-value-12";
		const modelsFile = JSON.stringify({
			providers: {
				fake: {
					...JSON.parse(modelsJson({ baseUrl: "http://127.0.0.1:9/v1" })).providers.fake,
					apiKey: "$MODEL_ONLY_KEY",
					headers: { "x-team": "$MODEL_ONLY_HEADER" },
				},
			},
		});
		h = await Harness.start({
			piArgv: FAKE_PI,
			modelsFile,
			noModelGate: true,
			hostEnv: {
				PATH: process.env.PATH,
				MODEL_ONLY_KEY: modelValue,
				MODEL_ONLY_HEADER: "model-header-value-91",
				SFLY_ASSISTANT_SECRET: "s".repeat(32),
			},
		});
		const id = crypto.randomUUID();
		await h.prompt(id, { text: "hang", secret_env: { TURN_TOKEN: turnValue } });
		const path = join(h.dataDir, "sessions", id, "turn.json");
		await eventually(() => {
			if (!existsSync(path)) throw new Error("还没有配置文件");
		});
		const raw = readFileSync(path, "utf8");
		const parsed = JSON.parse(raw) as TurnConfig;
		expect(parsed.secrets).toEqual([turnValue]);
		expect(raw).not.toContain(modelValue);
		expect(raw).not.toContain("model-header-value-91");
		await h.abort(id, 1);
		await h.turnEnd(id);
	}, 60_000);
});
