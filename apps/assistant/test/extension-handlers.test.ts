// 扩展的事件处理函数：压缩、分支摘要、会话开始的核对，和入口的接线。
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	SessionBeforeCompactEvent,
	SessionStartEvent,
	ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import {
	type CompactionDeps,
	createCompactionHandler,
	createTreeGuard,
	registryStream,
} from "../src/extension/compaction.js";
import loadExtension from "../src/extension/extension.js";
import { type Code, log } from "../src/extension/log.js";
import { maskValue } from "../src/extension/session-mask.js";
import { createToolCheck } from "../src/extension/tool-check.js";

// 入口用的 compact 换成可控的。
const wiredCompact = vi.hoisted(() => vi.fn());
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...(await importOriginal<typeof import("@earendil-works/pi-coding-agent")>()),
	compact: wiredCompact,
}));

type Compact = CompactionDeps["compact"];
type CompactResult = Awaited<ReturnType<Compact>>;

const SECRET = "sk-test-value-0123456789";
const MASKED = "******";
const FIXED_LINE = /^\[sfly-extension\] [a-z:-]+\n$/;

let root: string;
let stderr: string[];
let stdoutWrite: Mock;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "sfly-ext-handlers-")));
	stderr = [];
	vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
		stderr.push(String(chunk));
		return true;
	});
	stdoutWrite = vi.fn(() => true);
	vi.spyOn(process.stdout, "write").mockImplementation(stdoutWrite as never);
	wiredCompact.mockReset();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 共用的假对象
// ---------------------------------------------------------------------------

const MODEL = { id: "m", provider: "p", api: "test-api" } as const;
const PREPARATION = { firstKeptEntryId: "entry-7", tokensBefore: 1234 } as never;

function compactEvent(signal = new AbortController().signal): SessionBeforeCompactEvent {
	return {
		type: "session_before_compact",
		preparation: PREPARATION,
		branchEntries: [],
		customInstructions: "keep decisions",
		reason: "threshold",
		willRetry: false,
		signal,
	};
}

function compactCtx(model: unknown) {
	const streamSimple = vi.fn(() => "stream" as never);
	const ctx = { model, modelRegistry: { streamSimple } } as unknown as ExtensionContext;
	return { ctx, streamSimple };
}

function okResult(): CompactResult {
	return {
		summary: `summary with ${SECRET}`,
		firstKeptEntryId: `entry-${SECRET}`,
		tokensBefore: 1234,
		usage: { input: 1, output: 2 } as never,
		details: { readFiles: [`/work/${SECRET}.txt`], [SECRET]: "key" },
	};
}

/** 压缩处理函数的依赖：默认全部正常，按需覆盖。 */
function compactionDeps(over: Partial<CompactionDeps> = {}) {
	const logs: Code[] = [];
	const refresh = vi.fn(() => true);
	const state = { fresh: true, refresh };
	const stream = vi.fn() as never;
	const deps: CompactionDeps = {
		compact: vi.fn(async () => okResult()) as unknown as Compact,
		mask: (value) => maskValue(value, new Set([SECRET])),
		state,
		log: (code) => logs.push(code),
		getThinkingLevel: () => "medium",
		streamFor: () => stream,
		...over,
	};
	return { deps, logs, refresh, stream };
}

/** 调用的结果：返回值或抛出的错误。 */
async function settle<T>(run: () => Promise<T>): Promise<{ value?: T; error?: unknown }> {
	try {
		return { value: await run() };
	} catch (error) {
		return { error };
	}
}

function tool(name: string, path: string | undefined): Pick<ToolInfo, "name" | "sourceInfo"> {
	return {
		name,
		sourceInfo: (path === undefined ? undefined : { path }) as ToolInfo["sourceInfo"],
	};
}

const NAMES = ["read", "bash", "edit", "write"];

function shutdownCtx() {
	const shutdown = vi.fn();
	return { ctx: { shutdown } as unknown as ExtensionContext, shutdown };
}

const START: SessionStartEvent = { type: "session_start", reason: "startup" };

// ---------------------------------------------------------------------------
// 压缩
// ---------------------------------------------------------------------------

describe("压缩", () => {
	it("场景 H01", async () => {
		const { deps, logs, stream } = compactionDeps();
		const { ctx } = compactCtx(MODEL);
		const signal = new AbortController().signal;
		const result = await createCompactionHandler(deps)(compactEvent(signal), ctx);
		expect(deps.compact).toHaveBeenCalledTimes(1);
		expect(deps.compact).toHaveBeenCalledWith(
			PREPARATION,
			MODEL,
			undefined,
			undefined,
			"keep decisions",
			signal,
			"medium",
			stream,
		);
		expect(Object.keys(result)).toEqual(["compaction"]);
		expect(Object.keys(result.compaction ?? {}).sort()).toEqual(
			["details", "firstKeptEntryId", "summary", "tokensBefore", "usage"].sort(),
		);
		expect(result.compaction?.summary).toBe(`summary with ${MASKED}`);
		expect(result.compaction?.details).toEqual({
			readFiles: [`/work/${MASKED}.txt`],
			[MASKED]: "key",
		});
		expect(result.compaction?.firstKeptEntryId).toBe(`entry-${SECRET}`);
		expect(result.compaction?.tokensBefore).toBe(1234);
		expect(result.compaction?.usage).toEqual({ input: 1, output: 2 });
		expect(logs).toEqual([]);
	});

	it("场景 H02", async () => {
		const { ctx, streamSimple } = compactCtx(MODEL);
		const stream = registryStream(ctx);
		const model = { id: "x" } as never;
		const context = { messages: [] } as never;
		const options = { maxTokens: 9 } as never;
		expect(stream(model, context, options)).toBe("stream");
		expect(streamSimple).toHaveBeenCalledWith(model, context, options);
	});

	it("场景 H03", async () => {
		const { deps, logs } = compactionDeps({
			compact: vi.fn(async () => {
				throw new Error(`upstream ${SECRET}`);
			}) as unknown as Compact,
		});
		const result = await createCompactionHandler(deps)(compactEvent(), compactCtx(MODEL).ctx);
		expect(result).toEqual({ cancel: true });
		expect(logs).toEqual(["failed"]);
	});

	it("场景 H04", async () => {
		const { deps, logs } = compactionDeps({
			streamFor: () => {
				throw new Error(`auth ${SECRET}`);
			},
		});
		const result = await createCompactionHandler(deps)(compactEvent(), compactCtx(MODEL).ctx);
		expect(result).toEqual({ cancel: true });
		expect(logs).toEqual(["failed"]);
		expect(deps.compact).not.toHaveBeenCalled();
	});

	it("场景 H05", async () => {
		const { deps, logs, refresh } = compactionDeps();
		refresh.mockReturnValue(false);
		const result = await createCompactionHandler({
			...deps,
			state: { fresh: false, refresh },
		})(compactEvent(), compactCtx(MODEL).ctx);
		expect(result).toEqual({ cancel: true });
		expect(logs).toEqual(["config-unreadable"]);
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(deps.compact).not.toHaveBeenCalled();
	});

	it("场景 H06", async () => {
		const { deps, logs, refresh } = compactionDeps();
		const result = await createCompactionHandler({
			...deps,
			state: { fresh: false, refresh },
		})(compactEvent(), compactCtx(MODEL).ctx);
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(deps.compact).toHaveBeenCalledTimes(1);
		expect(result.compaction?.summary).toBe(`summary with ${MASKED}`);
		expect(logs).toEqual([]);
	});

	it("场景 H07", async () => {
		const { deps, refresh } = compactionDeps();
		await createCompactionHandler(deps)(compactEvent(), compactCtx(MODEL).ctx);
		expect(refresh).not.toHaveBeenCalled();
		expect(deps.compact).toHaveBeenCalledTimes(1);
	});

	it("场景 H08", async () => {
		for (const model of [undefined, null]) {
			const { deps, logs, refresh } = compactionDeps();
			const result = await createCompactionHandler(deps)(compactEvent(), compactCtx(model).ctx);
			expect(result).toEqual({ cancel: true });
			expect(logs).toEqual(["no-model"]);
			expect(refresh).not.toHaveBeenCalled();
			expect(deps.compact).not.toHaveBeenCalled();
		}
	});

	it("场景 H09", async () => {
		const { deps, logs, refresh } = compactionDeps();
		const result = await createCompactionHandler(deps)(
			compactEvent(),
			compactCtx({ ...MODEL, api: "pi-virtual" }).ctx,
		);
		expect(result).toEqual({ cancel: true });
		expect(logs).toEqual(["virtual-model"]);
		expect(refresh).not.toHaveBeenCalled();
		expect(deps.compact).not.toHaveBeenCalled();
	});

	it("场景 H10", async () => {
		const masks: CompactionDeps["mask"][] = [
			() => {
				throw new Error(`mask ${SECRET}`);
			},
			() => 42,
			() => undefined,
			(value) => {
				if (typeof value === "string") return value;
				throw new Error(`details ${SECRET}`);
			},
		];
		for (const mask of masks) {
			const { deps, logs } = compactionDeps({ mask });
			const result = await createCompactionHandler(deps)(compactEvent(), compactCtx(MODEL).ctx);
			expect(result).toEqual({ cancel: true });
			expect(logs).toEqual(["failed"]);
		}
	});

	it("场景 H11", async () => {
		const throwing = (): never => {
			throw new Error(SECRET);
		};
		const variants: Partial<CompactionDeps>[] = [
			{ getThinkingLevel: throwing },
			{ state: { fresh: false, refresh: throwing } },
			{
				state: {
					get fresh(): boolean {
						return throwing();
					},
					refresh: () => true,
				},
			},
			{ compact: (() => throwing()) as unknown as Compact },
			{ compact: vi.fn(async () => null) as unknown as Compact },
		];
		for (const over of variants) {
			const { deps, logs } = compactionDeps(over);
			const result = await createCompactionHandler(deps)(compactEvent(), compactCtx(MODEL).ctx);
			expect(result).toEqual({ cancel: true });
			expect(logs).toEqual(["failed"]);
		}
		const { deps } = compactionDeps();
		const broken = {
			get model(): never {
				return throwing();
			},
		} as unknown as ExtensionContext;
		expect(await createCompactionHandler(deps)(compactEvent(), broken)).toEqual({ cancel: true });
	});

	it("场景 H12", async () => {
		const throwing = (): never => {
			throw new Error(SECRET);
		};
		const variants: Array<[Partial<CompactionDeps>, unknown]> = [
			[{}, MODEL],
			[{}, undefined],
			[{}, { ...MODEL, api: "pi-virtual" }],
			[{ state: { fresh: false, refresh: () => false } }, MODEL],
			[{ compact: vi.fn(async () => throwing()) as unknown as Compact }, MODEL],
			[{ streamFor: throwing }, MODEL],
			[{ mask: throwing }, MODEL],
			[{ getThinkingLevel: throwing }, MODEL],
		];
		for (const [over, model] of variants) {
			const { deps } = compactionDeps(over);
			const { ctx } = compactCtx(model);
			const outcome = await settle(() => createCompactionHandler(deps)(compactEvent(), ctx));
			expect(outcome.error).toBeUndefined();
			expect(outcome.value).toBeTypeOf("object");
			const value = outcome.value ?? {};
			expect(value.cancel === true || value.compaction !== undefined).toBe(true);
		}
	});

	it("场景 H13", async () => {
		const leaking = new Error(`${SECRET} at /srv/internal/token`);
		const throwing = (): never => {
			throw leaking;
		};
		const variants: Array<[Partial<CompactionDeps>, unknown]> = [
			[{ compact: vi.fn(async () => throwing()) as unknown as Compact }, MODEL],
			[{ streamFor: throwing }, MODEL],
			[{ mask: throwing }, MODEL],
			[{ state: { fresh: false, refresh: () => false } }, MODEL],
			[{}, { ...MODEL, api: "pi-virtual" }],
			[{}, undefined],
		];
		for (const [over, model] of variants) {
			const { deps } = compactionDeps({ ...over, log });
			await createCompactionHandler(deps)(compactEvent(), compactCtx(model).ctx);
		}
		expect(stderr).toEqual([
			"[sfly-extension] failed\n",
			"[sfly-extension] failed\n",
			"[sfly-extension] failed\n",
			"[sfly-extension] config-unreadable\n",
			"[sfly-extension] virtual-model\n",
			"[sfly-extension] no-model\n",
		]);
		const all = stderr.join("");
		expect(all).not.toContain(SECRET);
		expect(all).not.toContain("/srv/internal");
		expect(stdoutWrite).not.toHaveBeenCalled();
	});

	it("场景 H33", async () => {
		const cases: Array<[unknown, number | undefined]> = [
			[567, 567],
			[0, 0],
			[Number.NaN, undefined],
			[Number.POSITIVE_INFINITY, undefined],
			["567", undefined],
			[null, undefined],
			[undefined, undefined],
		];
		for (const [value, expected] of cases) {
			const { deps, logs } = compactionDeps({
				compact: vi.fn(async () => ({
					...okResult(),
					estimatedTokensAfter: value,
				})) as unknown as Compact,
			});
			const result = await createCompactionHandler(deps)(compactEvent(), compactCtx(MODEL).ctx);
			const compaction = result.compaction;
			expect(compaction?.summary, String(value)).toBe(`summary with ${MASKED}`);
			if (expected === undefined) {
				expect(Object.hasOwn(compaction ?? {}, "estimatedTokensAfter"), String(value)).toBe(false);
			} else {
				expect(compaction?.estimatedTokensAfter, String(value)).toBe(expected);
			}
			expect(logs).toEqual([]);
		}
	});
});

// ---------------------------------------------------------------------------
// 分支摘要
// ---------------------------------------------------------------------------

describe("分支摘要", () => {
	it("场景 H14", async () => {
		const logs: Code[] = [];
		const guard = createTreeGuard({ log: (code) => logs.push(code) });
		expect(await guard()).toEqual({ cancel: true });
		expect(await guard()).toEqual({ cancel: true });
		expect(logs).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// 会话开始的核对
// ---------------------------------------------------------------------------

describe("会话开始的核对", () => {
	let own: string;
	let other: string;

	beforeEach(() => {
		own = join(root, "own.js");
		other = join(root, "other.js");
		writeFileSync(own, "");
		writeFileSync(other, "");
	});

	function check(tools: Pick<ToolInfo, "name" | "sourceInfo">[], active = NAMES, ownPath = own) {
		const logs: Code[] = [];
		const handler = createToolCheck({
			ownPath,
			getAllTools: () => tools,
			getActiveTools: () => active,
			log: (code) => logs.push(code),
		});
		return { handler, logs };
	}

	it("场景 H15", async () => {
		const { handler, logs } = check(NAMES.map((name) => tool(name, own)));
		const { ctx, shutdown } = shutdownCtx();
		await handler(START, ctx);
		expect(logs).toEqual([]);
		expect(shutdown).not.toHaveBeenCalled();
	});

	it("场景 H16", async () => {
		const { handler, logs } = check([tool("read", own), tool("edit", own)]);
		const { ctx, shutdown } = shutdownCtx();
		await handler(START, ctx);
		expect(logs).toEqual(["tools-missing:bash", "tools-missing:write"]);
		expect(shutdown).toHaveBeenCalledTimes(1);
	});

	it("场景 H17", async () => {
		const { handler, logs } = check([], []);
		const { ctx, shutdown } = shutdownCtx();
		await handler(START, ctx);
		expect(logs).toEqual([
			"tools-missing:read",
			"tools-missing:bash",
			"tools-missing:edit",
			"tools-missing:write",
		]);
		expect(shutdown).toHaveBeenCalledTimes(1);
	});

	it("场景 H18", async () => {
		const tools = [tool("read", "builtin:read"), ...NAMES.slice(1).map((name) => tool(name, own))];
		const { handler, logs } = check(tools);
		const { ctx, shutdown } = shutdownCtx();
		await handler(START, ctx);
		expect(logs).toEqual(["tools-missing:read"]);
		expect(shutdown).toHaveBeenCalledTimes(1);
	});

	it("场景 H19", async () => {
		const tools = NAMES.map((name) => tool(name, name === "write" ? other : own));
		const { handler, logs } = check(tools);
		const { ctx, shutdown } = shutdownCtx();
		await handler(START, ctx);
		expect(logs).toEqual(["tools-missing:write"]);
		expect(shutdown).toHaveBeenCalledTimes(1);
	});

	it("场景 H20", async () => {
		const tools = [...NAMES.map((name) => tool(name, own)), tool("edit", other)];
		const { handler, logs } = check(tools);
		const { ctx, shutdown } = shutdownCtx();
		await handler(START, ctx);
		expect(logs).toEqual(["tools-missing:edit"]);
		expect(shutdown).toHaveBeenCalledTimes(1);
	});

	it("场景 H21", async () => {
		const tools = NAMES.map((name) => tool(name, name === "bash" ? undefined : own));
		const { handler, logs } = check(tools);
		const { ctx, shutdown } = shutdownCtx();
		await handler(START, ctx);
		expect(logs).toEqual(["tools-missing:bash"]);
		expect(shutdown).toHaveBeenCalledTimes(1);
	});

	it("场景 H22", async () => {
		const { handler, logs } = check(
			NAMES.map((name) => tool(name, own)),
			["read", "bash", "write"],
		);
		const { ctx, shutdown } = shutdownCtx();
		await handler(START, ctx);
		expect(logs).toEqual(["tools-missing:edit"]);
		expect(shutdown).toHaveBeenCalledTimes(1);
	});

	it("场景 H23", async () => {
		const link = join(root, "link.js");
		symlinkSync(own, link);
		for (const [registered, ownPath] of [
			[link, own],
			[own, link],
		]) {
			const { handler, logs } = check(
				NAMES.map((name) => tool(name, registered)),
				NAMES,
				ownPath,
			);
			const { ctx, shutdown } = shutdownCtx();
			await handler(START, ctx);
			expect(logs).toEqual([]);
			expect(shutdown).not.toHaveBeenCalled();
		}
	});

	it("场景 H24", async () => {
		const throwing = (): never => {
			throw new Error(SECRET);
		};
		for (const deps of [
			{ getAllTools: throwing, getActiveTools: () => NAMES },
			{ getAllTools: () => NAMES.map((name) => tool(name, own)), getActiveTools: throwing },
		]) {
			const handler = createToolCheck({ ownPath: own, ...deps, log });
			const { ctx, shutdown } = shutdownCtx();
			const outcome = await settle(() => handler(START, ctx));
			expect(outcome.error).toBeUndefined();
			expect(shutdown).toHaveBeenCalledTimes(1);
		}
		expect(stderr).toEqual(["[sfly-extension] failed\n", "[sfly-extension] failed\n"]);
	});

	it("场景 H34", async () => {
		const throwing = (): never => {
			throw new Error(SECRET);
		};
		const { handler, logs } = check([]);
		const shutdown = vi.fn(throwing);
		const outcome = await settle(() => handler(START, { shutdown } as unknown as ExtensionContext));
		expect(outcome.error).toBeUndefined();
		expect(logs).toEqual([
			"tools-missing:read",
			"tools-missing:bash",
			"tools-missing:edit",
			"tools-missing:write",
			"failed",
		]);
		expect(shutdown).toHaveBeenCalledTimes(2);

		const broken = createToolCheck({
			ownPath: own,
			getAllTools: throwing,
			getActiveTools: () => NAMES,
			log,
		});
		const second = vi.fn(throwing);
		const again = await settle(() =>
			broken(START, { shutdown: second } as unknown as ExtensionContext),
		);
		expect(again.error).toBeUndefined();
		expect(second).toHaveBeenCalledTimes(1);
		expect(stderr).toEqual(["[sfly-extension] failed\n"]);
	});
});

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

const EXTENSION_FILE = join(import.meta.dirname, "..", "src", "extension", "extension.ts");
const MODEL_KEY = "model-key-value-0001";
const TURN_SECRET = "turn-secret-value-0002";

describe("入口", () => {
	let turnPath: string;

	beforeEach(() => {
		const agentDir = join(root, "agent");
		mkdirSync(agentDir);
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({ providers: { p: { apiKey: "$TEST_MODEL_KEY", models: [{ id: "m" }] } } }),
		);
		turnPath = join(root, "turn.json");
		writeTurn({ secrets: [TURN_SECRET] });
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		vi.stubEnv("TEST_MODEL_KEY", MODEL_KEY);
		vi.stubEnv("SFLY_ASSISTANT_TURN_CONFIG", turnPath);
	});

	function writeTurn(extra: Record<string, unknown>): void {
		writeFileSync(
			turnPath,
			JSON.stringify({
				address: "127.0.0.1:1",
				ticket: "t",
				workdir: root,
				env: {},
				defaultTimeoutSeconds: 5,
				...extra,
			}),
		);
	}

	/** 假的 pi：记下订阅的事件和注册的工具。 */
	function fakePi(over: Partial<Record<keyof ExtensionAPI, unknown>> = {}) {
		const events: string[] = [];
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
		const tools: string[] = [];
		const pi = {
			registerTool: (t: { name: string }) => tools.push(t.name),
			on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
				events.push(event);
				handlers.set(event, handler);
			},
			getAllTools: () => NAMES.map((name) => tool(name, EXTENSION_FILE)),
			getActiveTools: () => NAMES,
			getThinkingLevel: () => "high",
			...over,
		} as unknown as ExtensionAPI;
		const handler = (event: string) => {
			const found = handlers.get(event);
			if (!found) throw new Error(event);
			return found;
		};
		return { pi, events, tools, handler };
	}

	function thrown(fn: () => unknown): Error {
		try {
			fn();
		} catch (error) {
			return error as Error;
		}
		throw new Error("H");
	}

	it("场景 H25", () => {
		const { pi, events, tools } = fakePi();
		loadExtension(pi);
		expect(events).toEqual([
			"session_start",
			"before_agent_start",
			"message_end",
			"session_before_compact",
			"session_before_tree",
		]);
		expect(tools).toHaveLength(4);
		expect(new Set(tools)).toEqual(new Set(NAMES));
	});

	it("场景 H26", () => {
		const setups: Array<() => void> = [
			() => vi.stubEnv("SFLY_ASSISTANT_TURN_CONFIG", ""),
			() => vi.stubEnv("PI_CODING_AGENT_DIR", ""),
			() => vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "missing")),
			() => writeFileSync(join(root, "agent", "models.json"), "{"),
		];
		for (const setup of setups) {
			setup();
			const { pi, events, tools } = fakePi();
			const error = thrown(() => loadExtension(pi));
			expect(error.message).toBe("init-failed");
			expect(error.cause).toBeUndefined();
			expect(events).toEqual([]);
			expect(tools).toEqual([]);
		}
		expect(stderr).toEqual([]);
	});

	it("场景 H27", () => {
		const throwing = (): never => {
			throw new Error(SECRET);
		};
		for (const over of [{ registerTool: throwing }, { on: throwing }]) {
			const { pi } = fakePi(over);
			const error = thrown(() => loadExtension(pi));
			expect(error.message).toBe("init-failed");
			expect(error.cause).toBeUndefined();
			expect(String(error.stack)).not.toContain(SECRET);
		}
	});

	it("场景 H28", async () => {
		const { pi, handler } = fakePi();
		loadExtension(pi);
		const compactHandler = handler("session_before_compact");
		for (const model of [undefined, { ...MODEL, api: "pi-virtual" }]) {
			expect(await compactHandler(compactEvent(), compactCtx(model).ctx)).toEqual({ cancel: true });
		}
		expect(await handler("session_before_tree")({}, {})).toEqual({ cancel: true });
		expect(wiredCompact).not.toHaveBeenCalled();
		expect(stderr).toEqual(["[sfly-extension] no-model\n", "[sfly-extension] virtual-model\n"]);
	});

	it("场景 H29", async () => {
		const { pi, handler } = fakePi();
		loadExtension(pi);
		expect(await handler("before_agent_start")({}, {})).toBeUndefined();
		wiredCompact.mockResolvedValue({
			summary: `a ${MODEL_KEY} b ${TURN_SECRET}`,
			firstKeptEntryId: "entry-1",
			tokensBefore: 10,
			usage: undefined,
			details: { readFiles: [`/w/${TURN_SECRET}`], [MODEL_KEY]: 1 },
		});
		const { ctx, streamSimple } = compactCtx(MODEL);
		const signal = new AbortController().signal;
		const result = (await handler("session_before_compact")(compactEvent(signal), ctx)) as {
			compaction: { summary: string; details: unknown };
		};
		expect(result.compaction.summary).toBe(`a ${MASKED} b ${MASKED}`);
		expect(result.compaction.details).toEqual({ readFiles: [`/w/${MASKED}`], [MASKED]: 1 });
		expect(wiredCompact).toHaveBeenCalledTimes(1);
		const args = wiredCompact.mock.calls[0] ?? [];
		expect(args.slice(0, 7)).toEqual([
			PREPARATION,
			MODEL,
			undefined,
			undefined,
			"keep decisions",
			signal,
			"high",
		]);
		const stream = args[7] as (...a: unknown[]) => unknown;
		stream("m1", "c1", "o1");
		expect(streamSimple).toHaveBeenCalledWith("m1", "c1", "o1");
		expect(stderr).toEqual([]);
	});

	it("场景 H30", async () => {
		const { pi, handler } = fakePi();
		loadExtension(pi);
		writeTurn({});
		wiredCompact.mockResolvedValue(okResult());
		expect(await handler("session_before_compact")(compactEvent(), compactCtx(MODEL).ctx)).toEqual({
			cancel: true,
		});
		unlinkSync(turnPath);
		expect(await handler("session_before_compact")(compactEvent(), compactCtx(MODEL).ctx)).toEqual({
			cancel: true,
		});
		expect(wiredCompact).not.toHaveBeenCalled();
		expect(stderr).toEqual([
			"[sfly-extension] config-unreadable\n",
			"[sfly-extension] config-unreadable\n",
		]);
	});

	it("场景 H31", async () => {
		const ok = fakePi();
		loadExtension(ok.pi);
		const first = shutdownCtx();
		await ok.handler("session_start")(START, first.ctx);
		expect(first.shutdown).not.toHaveBeenCalled();
		expect(stderr).toEqual([]);

		const builtin = fakePi({
			getAllTools: () => NAMES.map((name) => tool(name, `builtin:${name}`)),
		});
		loadExtension(builtin.pi);
		const second = shutdownCtx();
		await builtin.handler("session_start")(START, second.ctx);
		expect(second.shutdown).toHaveBeenCalledTimes(1);
		expect(stderr).toEqual([
			"[sfly-extension] tools-missing:read\n",
			"[sfly-extension] tools-missing:bash\n",
			"[sfly-extension] tools-missing:edit\n",
			"[sfly-extension] tools-missing:write\n",
		]);
	});

	it("场景 H32", async () => {
		const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		const { pi, handler } = fakePi();
		loadExtension(pi);
		const message = {
			role: "assistant",
			get content(): never {
				throw new Error(SECRET);
			},
		};
		await handler("message_end")({ type: "message_end", message }, {});
		expect(exit).toHaveBeenCalledWith(70);
		for (const line of stderr) expect(line).toMatch(FIXED_LINE);
		expect(stderr.join("")).not.toContain(SECRET);
	});
});

// ---------------------------------------------------------------------------
// 固定码
// ---------------------------------------------------------------------------

describe("固定码", () => {
	it("场景 H35", async () => {
		const write = vi.mocked(process.stderr.write);
		write.mockImplementation(() => {
			throw new Error(SECRET);
		});
		expect(() => log("failed")).not.toThrow();

		const failing = compactionDeps({
			log,
			compact: vi.fn(async () => {
				throw new Error(SECRET);
			}) as unknown as Compact,
		});
		const failed = await settle(() =>
			createCompactionHandler(failing.deps)(compactEvent(), compactCtx(MODEL).ctx),
		);
		expect(failed).toEqual({ value: { cancel: true } });
		const noModel = compactionDeps({ log });
		const cancelled = await settle(() =>
			createCompactionHandler(noModel.deps)(compactEvent(), compactCtx(undefined).ctx),
		);
		expect(cancelled).toEqual({ value: { cancel: true } });
		expect(noModel.deps.compact).not.toHaveBeenCalled();
		expect(await settle(() => createTreeGuard({ log })())).toEqual({ value: { cancel: true } });

		const own = join(root, "own.js");
		writeFileSync(own, "");
		const missing = createToolCheck({
			ownPath: own,
			getAllTools: () => [],
			getActiveTools: () => [],
			log,
		});
		const first = shutdownCtx();
		expect((await settle(() => missing(START, first.ctx))).error).toBeUndefined();
		expect(first.shutdown).toHaveBeenCalledTimes(1);
		const broken = createToolCheck({
			ownPath: own,
			getAllTools: () => {
				throw new Error(SECRET);
			},
			getActiveTools: () => NAMES,
			log,
		});
		const second = shutdownCtx();
		expect((await settle(() => broken(START, second.ctx))).error).toBeUndefined();
		expect(second.shutdown).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalled();
	});
});
