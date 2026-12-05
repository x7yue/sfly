// 工具调用的标识按自由文本打码：真的助手服务、真的 pi、假的模型；事件的（类型，标识）次序和共用夹具
// （packages/schema/test/fixtures/tool-event-pairing.json）一致。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	AssistantEvent,
	type AssistantEvent as AssistantEventType,
	SessionEvent,
} from "@sfly/schema";
import { afterEach, describe, expect, it } from "vitest";
import { compileShape, maskByShape } from "../src/mask-shape.js";
import { Redactor } from "../src/redact.js";
import { PROTOCOL_PATHS } from "../src/redact-event.js";
import { Harness } from "./support/harness.js";

const FIXTURE_PATH = fileURLToPath(
	new URL("../../../packages/schema/test/fixtures/tool-event-pairing.json", import.meta.url),
);

type Pairing = Record<string, unknown>;
interface Fixture {
	single: Pairing[];
	double: { sequential: Pairing[]; interleaved: Pairing[] };
	partial: Pairing[];
}
// 文件不在时直接抛错：不跳过，也没有写在测试里的替身。
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as Fixture;

const TOOL_TYPES = new Set(["tool_call", "tool_output", "tool_result"]);

/** 工具事件的（类型，标识）次序；连着的同一个标识的 `tool_output` 折成一条。 */
function sequence(events: ReadonlyArray<{ type: string; call_id?: unknown }>): string[] {
	const out: string[] = [];
	for (const event of events) {
		if (!TOOL_TYPES.has(event.type)) continue;
		const entry = `${event.type}:${String(event.call_id)}`;
		if (event.type === "tool_output" && out.at(-1) === entry) continue;
		out.push(entry);
	}
	return out;
}

describe("共用夹具", () => {
	it("夹具文件在，各组的事件数量对", () => {
		expect(existsSync(FIXTURE_PATH)).toBe(true);
		expect(fixture.single).toHaveLength(5);
		expect(fixture.double.sequential).toHaveLength(6);
		expect(fixture.double.interleaved).toHaveLength(6);
		expect(fixture.partial).toHaveLength(6);
	});

	it("折叠之后的次序：单个调用、两个调用、部分打码", () => {
		expect(sequence(fixture.single as never)).toEqual([
			"tool_call:******",
			"tool_output:******",
			"tool_result:******",
		]);
		expect(sequence(fixture.double.sequential as never)).toEqual([
			"tool_call:******",
			"tool_output:******",
			"tool_result:******",
			"tool_call:******",
			"tool_output:******",
			"tool_result:******",
		]);
		expect(sequence(fixture.partial as never)).toEqual([
			"tool_call:c******1",
			"tool_output:c******1",
			"tool_result:c******1",
			"tool_call:c******2",
			"tool_output:c******2",
			"tool_result:c******2",
		]);
	});
});

describe("快照里在跑的工具的标识", () => {
	it("按会话事件的模式处理：当自由文本打码", () => {
		const { shape } = compileShape(SessionEvent, PROTOCOL_PATHS);
		const redactor = new Redactor();
		redactor.add(["call_1"], { toExtension: false });
		const snapshot = {
			type: "snapshot",
			status: "running",
			partial_text: "",
			running_tool: { call_id: "call_1", tool: "command", title: "t", output: "o" },
			steer_queue: [],
			waiting_for: null,
			queue_position: null,
		};
		const out = maskByShape(shape, snapshot, redactor) as typeof snapshot;
		expect(out.running_tool.call_id).toBe("******");
		expect(SessionEvent.safeParse(out).success).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// 真的 pi、假的模型
// ---------------------------------------------------------------------------

describe("工具调用的标识在公开的事件里", () => {
	let h: Harness | undefined;
	afterEach(async () => {
		await h?.close();
		h = undefined;
	});

	/** 起一个助手服务，把模型文件里的密钥位置换成给定的值。 */
	async function start(provider: { apiKey: string; headers?: Record<string, string> }) {
		const harness = await Harness.start({ noModelGate: true });
		const path = harness.managerOptions.modelsFile;
		const file = JSON.parse(readFileSync(path, "utf8")) as {
			providers: Record<string, Record<string, unknown>>;
		};
		const fake = file.providers.fake as Record<string, unknown>;
		fake.apiKey = provider.apiKey;
		if (provider.headers) fake.headers = provider.headers;
		writeFileSync(path, JSON.stringify(file));
		return harness;
	}

	const bash = (command: string) => ({
		tool: "bash" as const,
		args: { command, timeout: 30 },
	});

	async function run(harness: Harness, script: string) {
		const id = crypto.randomUUID();
		await harness.prompt(id, { text: script });
		const end = await harness.turnEnd(id, 1, 150_000);
		expect(end.outcome).toBe("completed");
		return harness.events.of(id).map((r) => r.event) as AssistantEventType[];
	}

	it("标识 A：三类事件的公开标识，次序和夹具一致，内部的配对不受影响", async () => {
		h = await start({ apiKey: "call_1" });
		h.model.scripts.set("剧本 A", [
			bash("printf 'one\\n'; sleep 1; printf 'two\\n'; sleep 1; printf 'three\\n'"),
			{ text: "完成。" },
		]);
		const events = await run(h, "剧本 A");
		for (const event of events) expect(AssistantEvent.safeParse(event).success).toBe(true);
		const tools = events.filter((e) => TOOL_TYPES.has(e.type));
		const outputs = events.filter((e) => e.type === "tool_output");
		expect(outputs.length).toBeGreaterThanOrEqual(2);
		const ids = new Set(tools.map((e) => (e as { call_id: string }).call_id));
		expect(ids).toEqual(new Set(["******"]));
		expect(sequence(events as never)).toEqual(sequence(fixture.single as never));
		// 内部配对用的是原来的标识：输出不是空的，结果不是错误、带真实的输出。
		const joined = outputs.map((e) => (e as { text: string }).text).join("");
		expect(joined.length).toBeGreaterThan(0);
		expect(joined).toContain("one");
		const result = events.find((e) => e.type === "tool_result");
		expect(result).toMatchObject({ is_error: false });
		expect((result as { text: string }).text).toContain("three");
	}, 180_000);

	it("标识 B：两个调用，公开的标识，各自的结果和输出，次序和夹具一致", async () => {
		h = await start({ apiKey: "call_1", headers: { "x-api-key": "call_2" } });
		h.model.scripts.set("剧本 B", [
			bash("printf 'first\\n'; sleep 0.5"),
			bash("printf 'second\\n'; sleep 0.5"),
			{ text: "完成。" },
		]);
		const events = await run(h, "剧本 B");
		const calls = events.filter((e) => e.type === "tool_call");
		const results = events.filter((e) => e.type === "tool_result");
		expect(calls).toHaveLength(2);
		expect(results).toHaveLength(2);
		for (const event of [...calls, ...results]) {
			expect((event as { call_id: string }).call_id).toBe("******");
		}
		expect((results[0] as { text: string }).text).toContain("first");
		expect((results[0] as { text: string }).text).not.toContain("second");
		expect((results[1] as { text: string }).text).toContain("second");
		expect(results.every((e) => (e as { is_error: boolean }).is_error === false)).toBe(true);
		expect(sequence(events as never)).toEqual(sequence(fixture.double.sequential as never));
	}, 180_000);

	it("标识 C：两个调用，公开的标识各不相同，次序和夹具一致", async () => {
		h = await start({ apiKey: "all_" });
		h.model.scripts.set("剧本 C", [
			bash("printf 'first\\n'; sleep 0.5"),
			bash("printf 'second\\n'; sleep 0.5"),
			{ text: "完成。" },
		]);
		const events = await run(h, "剧本 C");
		const calls = events.filter((e) => e.type === "tool_call") as Array<{ call_id: string }>;
		expect(calls.map((e) => e.call_id)).toEqual(["c******1", "c******2"]);
		const results = events.filter((e) => e.type === "tool_result") as Array<{
			call_id: string;
			text: string;
		}>;
		expect(results.map((e) => e.call_id)).toEqual(["c******1", "c******2"]);
		expect(results[0]?.text).toContain("first");
		expect(results[1]?.text).toContain("second");
		expect(sequence(events as never)).toEqual(sequence(fixture.partial as never));
	}, 180_000);
});
