// 带 Agent 凭据的 Agent 连上之后，发来的内容和排空中（版本不一致、带 Agent 凭据）的连接一样被管住，结果一致（原先是和以旧方式连接的 Agent 对比，#848）。真实控制面和数据库。
import { create, toBinary } from "@bufbuild/protobuf";
import { AgentMessageSchema } from "@sfly/proto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { MIN_AGENT_VERSION } from "../src/agents/min-agent-version.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { type AllocationProbe, startAllocationProbe } from "./support/allocation-probe.js";
import { connectTarget, type Outcome, type Step } from "./support/envelope-diff.js";
import { agentClock } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { type ParseObserver, startParseObserver } from "./support/parse-observer.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const LIMIT = 8 * 1024 * 1024;

function frame(payload: Uint8Array, flag = 0): Buffer {
	const bytes = Buffer.alloc(5 + payload.length);
	bytes[0] = flag;
	bytes.writeUInt32BE(payload.length, 1);
	Buffer.from(payload).copy(bytes, 5);
	return bytes;
}

function header(declared: number): Buffer {
	const bytes = Buffer.alloc(5);
	bytes.writeUInt32BE(declared, 1);
	return bytes;
}

const message = (body: Parameters<typeof create<typeof AgentMessageSchema>>[1]) =>
	toBinary(AgentMessageSchema, create(AgentMessageSchema, body));
const heartbeat = () => frame(message({ body: { case: "heartbeat", value: {} } }));

interface Seen {
	outcome: Outcome;
	/** 连接库解析到的入站长度（每条都应是 0）。 */
	library: number[];
	/** 收齐之后解码的入站长度。 */
	inline: number[];
	input: number[];
	libraryAllocations: number[];
	held: { bytes: number; count: number };
}

describe("带 Agent 凭据的 Agent 发来的内容", () => {
	let cp: TestControlPlane;
	let db: pg.Client;
	const clock = new ManualClock();
	let parses: ParseObserver | undefined;
	let probe: AllocationProbe | undefined;
	const targets: Record<"credential" | "draining", ReturnType<typeof connectTarget>> = {} as never;
	const names = { credential: "with-credential", draining: "draining-credential" };
	const tokens = { credential: "", draining: "" };

	const row = async (name: string) =>
		(await db.query("select status, last_auth_kind from agents where name = $1", [name])).rows[0] as
			| { status: string; last_auth_kind: string }
			| undefined;

	beforeAll(async () => {
		cp = await startTestControlPlane({ clock, agentMessageMaxBytes: LIMIT });
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
		tokens.credential = (
			await cp.current.agentCredentials.issue(DEFAULT_PROJECT, names.credential)
		).token;
		tokens.draining = (
			await cp.current.agentCredentials.issue(DEFAULT_PROJECT, names.draining)
		).token;
		for (const kind of ["credential", "draining"] as const) {
			targets[kind] = connectTarget({
				port: Number(new URL(cp.grpcUrl).port),
				handled: () => [],
				errors: () => [],
			});
		}
	});
	afterAll(async () => {
		parses?.stop();
		probe?.stop();
		for (const target of Object.values(targets)) target.close();
		await db?.end();
		await cp?.close();
	});

	// 排空连接和凭据连接一样带 Agent 凭据，只是版本和控制面不一致（ADR 0014：不派新任务，只等手上的任务做完）。
	const helloOf = (kind: "credential" | "draining") => () =>
		frame(
			message({
				body: {
					case: "hello",
					value: {
						name: names[kind],
						token: tokens[kind],
						slots: 1,
						agentVersion: kind === "draining" ? MIN_AGENT_VERSION : packageJson.version,
						...agentClock(clock.now(), 1_000_000_000_000),
					},
				},
			}),
		);

	const run = async (
		kind: "credential" | "draining",
		steps: Step[],
		expectedInline = 0,
	): Promise<Seen> => {
		parses = startParseObserver();
		probe = startAllocationProbe(1024 * 1024);
		const seenParses = parses;
		const seenProbe = probe;
		try {
			// 要数消息时，在客户端结束请求之前等观察器数满：结束之后其余帧可能被丢弃（同时跑别的测试文件时更明显）。
			const driveSteps: Step[] = steps.flatMap((step) =>
				"end" in step && expectedInline > 0
					? [
							{
								until: () =>
									Math.min(
										seenParses.lengths("inline").length,
										seenParses.lengths("library").length,
									) >= expectedInline,
							},
							step,
						]
					: [step],
			);
			const outcome = await targets[kind].drive(
				helloOf(kind),
				[
					{
						until: () => {
							seenParses.reset();
							seenProbe.records.length = 0;
							return true;
						},
					},
					...driveSteps,
				],
				{ untilWaitMs: 15_000 },
			);
			// 客户端流 close 之后控制面可能还在解析最后几帧（同时跑别的测试文件时更明显）：要数消息时先等它们都解析完。
			if (expectedInline > 0) {
				const deadline = Date.now() + 5000;
				while (
					Date.now() < deadline &&
					Math.min(seenParses.lengths("inline").length, seenParses.lengths("library").length) <
						expectedInline
				) {
					await new Promise((resolve) => setTimeout(resolve, 5));
				}
			}
			// 再等观察器安静一小会儿，拿到完整的入站记录。
			let last = -1;
			for (let i = 0; i < 100; i += 1) {
				if (seenParses.records.length === last) break;
				last = seenParses.records.length;
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			return {
				outcome,
				library: seenParses.lengths("library"),
				inline: seenParses.lengths("inline"),
				input: seenProbe.of("input"),
				libraryAllocations: seenProbe.of("library"),
				held: seenProbe.held(),
			};
		} finally {
			seenParses.stop();
			seenProbe.stop();
			parses = undefined;
			probe = undefined;
		}
	};

	const both = async (steps: Step[], expectedInline = 0) => {
		const credential = await run("credential", steps, expectedInline);
		const draining = await run("draining", steps, expectedInline);
		// 两条连接都是以 Agent 凭据认证的。
		expect((await row(names.credential))?.last_auth_kind).toBe("agent");
		expect((await row(names.draining))?.last_auth_kind).toBe("agent");
		expect(draining).toEqual(credential);
		return draining;
	};

	it("一块里很多条消息：每条按顺序解码一次，连接库只解析到空的标记，结果一致", async () => {
		const count = 300;
		const beat = heartbeat();
		const seen = await both(
			[
				{ write: Buffer.concat(Array.from({ length: count }, () => beat)) },
				{ wait: 100 },
				{ end: true },
			],
			count,
		);
		expect(seen.inline).toHaveLength(count);
		expect(seen.library.every((n) => n === 0)).toBe(true);
		expect(seen.outcome.closed).toBe(true);
	});

	it("声明很长的消息只发了一部分就结束：只留出一块缓冲、连接库没有另分配、结束后归还，结果一致", async () => {
		const seen = await both([
			{ write: header(LIMIT) },
			{ write: Buffer.alloc(2 * 1024 * 1024, 1) },
			{ wait: 50 },
			{ end: true },
		]);
		expect(seen.input).toEqual([LIMIT]);
		expect(seen.libraryAllocations).toEqual([]);
		expect(seen.held).toEqual({ bytes: 0, count: 0 });
		expect(seen.outcome.closed).toBe(true);
	});

	it("声明很长的消息只发了一部分就取消：同样归还，结果一致", async () => {
		const seen = await both([
			{ write: header(LIMIT) },
			{ write: Buffer.alloc(1024 * 1024, 1) },
			{ wait: 50 },
			{ cancel: true },
		]);
		expect(seen.input).toEqual([LIMIT]);
		expect(seen.libraryAllocations).toEqual([]);
		expect(seen.held).toEqual({ bytes: 0, count: 0 });
	});

	it("头只到一半就结束：不留出缓冲，结果一致", async () => {
		const seen = await both([{ write: header(LIMIT).subarray(0, 3) }, { wait: 50 }, { end: true }]);
		expect(seen.input).toEqual([]);
		expect(seen.libraryAllocations).toEqual([]);
		expect(seen.outcome.closed).toBe(true);
	});

	it("超过上限的消息：不留出缓冲、按上限拒绝，结果一致", async () => {
		const seen = await both([{ write: header(LIMIT + 1) }, { wait: 50 }]);
		expect(seen.input).toEqual([]);
		expect(seen.outcome.closed).toBe(true);
		expect(seen.outcome.status).toBe("8");
	});

	it("连接库不接受的标志：结局一致", async () => {
		const seen = await both([{ write: frame(Buffer.alloc(10), 1) }, { wait: 50 }]);
		expect(seen.inline).toEqual([]);
		expect(seen.outcome.closed).toBe(true);
	});
});
