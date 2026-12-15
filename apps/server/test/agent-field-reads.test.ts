// 按用途读 Agent 的登记信息。
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { StoredOrchestrationDocument } from "@sfly/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	agentDevNames,
	agentDevNodes,
	agentDevPackageMetadata,
	agentNames,
	agentReferenceInfo,
	agentSlots,
	agentStates,
} from "../src/agents/project-agents.js";
import { type Database, openDatabase } from "../src/db/database.js";
import { type AgentInfo, agents } from "../src/db/schema.js";
import { checkReferencedAgents } from "../src/engine/referenced-agents.js";
import { nodeTypeOf } from "../src/metrics/node-types.js";
import { devNodeTypes } from "../src/orchestrations/dev-node-types.js";
import { checkDocument } from "../src/orchestrations/document-checks.js";
import { referencedAgentStatus } from "../src/orchestrations/orchestration-list.js";
import { editContext } from "../src/orchestrations/scenario-edits.js";
import { DEFAULT_PROJECT, type ProjectId } from "../src/projects/project-id.js";
import { checkDevPackagesLoaded } from "../src/runs/dev-package-loaded.js";
import { createPreflight } from "../src/runs/preflight.js";
import { slotShortWarnings } from "../src/runs/slot-demand.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const MIB = 1024 * 1024;
const OTHER = "gamma" as ProjectId;
const AT = new Date("2026-01-01T00:00:00.000Z");

interface Read {
	text: string;
	bytes: number;
	rows: unknown[];
}

let testDb: TestDatabase;
let database: Database;
const reads: Read[] = [];

async function register(
	project: ProjectId,
	name: string,
	info: unknown,
	status = "online",
	disabledAt: Date | null = null,
) {
	await database.pool.query(
		`insert into agents (name, project_id, info, status, registered_at, last_seen_at, disabled_at)
		values ($1, $2, $3::jsonb, $4, $5, $5, $6)`,
		[name, project, JSON.stringify(info), status, AT, disabledAt],
	);
}

async function measured(run: () => Promise<unknown>): Promise<Read[]> {
	const from = reads.length;
	await run();
	return reads.slice(from);
}

const total = (list: Read[]) => list.reduce((sum, r) => sum + r.bytes, 0);

beforeAll(async () => {
	testDb = await createTestDatabase();
	database = openDatabase(testDb.url, () => {});
	await database.migrate();
	await database.pool.query(
		"insert into projects (id, display_name, created_at) values ($1, $1, $2)",
		[OTHER, AT],
	);
	const pool = database.pool as unknown as { query: (...args: unknown[]) => Promise<unknown> };
	const original = pool.query.bind(pool);
	pool.query = async (...args: unknown[]) => {
		const result = (await original(...args)) as { rows?: unknown[] };
		const first = args[0];
		const text = typeof first === "string" ? first : ((first as { text?: string }).text ?? "");
		const rows = result.rows ?? [];
		reads.push({ text, bytes: Buffer.byteLength(JSON.stringify(rows)), rows });
		return result;
	};
});

afterAll(async () => {
	await database?.close();
	await testDb?.drop();
});

beforeEach(() => {
	reads.length = 0;
});

describe("按用途读 Agent 的登记信息", () => {
	const BIG = ["big-0", "big-1", "big-2", "big-3"];
	const doc = {
		default_agent: "big-0",
		nodes: [
			{ id: "entry", kind: "entry", params: [] },
			{ id: "p", kind: "package", package: "demo-dev", node: "ping", agent: "big-1", inputs: {} },
			{ id: "q", kind: "package", package: "demo-dev", node: "ping", inputs: {} },
		],
		edges: [
			{ from: "entry", to: "p", kind: "chain" },
			{ from: "p", to: "q", kind: "chain" },
		],
		packages: { "demo-dev": "dev" },
	} as unknown as StoredOrchestrationDocument;
	const referenced = new Set(["big-0", "big-1"]);

	beforeAll(async () => {
		const pad = "x".repeat(6 * MIB);
		for (const name of BIG) {
			await register(DEFAULT_PROJECT, name, {
				agent_version: "1.0.0",
				os: "linux",
				arch: "x86_64",
				slots: 4,
				installed_packages: [{ name: "stub", version: "1.0.0" }],
				dev_packages: [
					{
						name: "demo-dev",
						source: "/src/demo-dev",
						metadata: {
							name: "demo-dev",
							version: "dev",
							nodes: [{ name: "ping", inputs: [], outputs: [] }],
							pad,
						},
					},
				],
				capabilities: [{ name: "peer", version: 1 }],
				peer: { port: 7000, public_address: "", listen_error: "" },
				source_address: "10.0.0.1",
			});
		}
	});

	it("按用途读 Agent 时只取用到的信息，不带回 Agent 上报的大段内容", async () => {
		// 1188-R1
		const preflight = createPreflight({ version: "1.0.0", now: () => AT, runLink: () => "" });
		const callers: Array<[string, () => Promise<unknown>]> = [
			["checkDocument", () => checkDocument(database.db, DEFAULT_PROJECT, doc)],
			["referencedAgentStatus", () => referencedAgentStatus(database.db, DEFAULT_PROJECT, doc)],
			["preflight", () => preflight(database.db, DEFAULT_PROJECT, doc)],
			["slotShortWarnings", () => slotShortWarnings(database.db, DEFAULT_PROJECT, doc)],
			[
				"checkReferencedAgents",
				() =>
					checkReferencedAgents(database.db, DEFAULT_PROJECT, [
						{
							nodeId: "p",
							input: "target",
							agent: "big-2",
							requirement: {
								metadata: { requires_agent: ">=1.0" },
								pkg: { name: "demo-dev", version: "dev" },
							},
						},
					]),
			],
			["checkDevPackagesLoaded", () => checkDevPackagesLoaded(database.db, DEFAULT_PROJECT, doc)],
			["devNodeTypes", () => devNodeTypes(database.db, DEFAULT_PROJECT, doc)],
			["editContext", () => editContext(database.db, DEFAULT_PROJECT, doc, [])],
			["nodeTypeOf", () => nodeTypeOf(database.db, DEFAULT_PROJECT, doc, "p", "big-1")],
			["agentNames", () => agentNames(database.db, DEFAULT_PROJECT)],
			["agentStates", () => agentStates(database.db, DEFAULT_PROJECT, BIG)],
			["agentSlots", () => agentSlots(database.db, DEFAULT_PROJECT, BIG)],
			["agentReferenceInfo", () => agentReferenceInfo(database.db, DEFAULT_PROJECT, BIG)],
			["agentDevNames", () => agentDevNames(database.db, DEFAULT_PROJECT)],
			["agentDevNodes", () => agentDevNodes(database.db, DEFAULT_PROJECT, BIG)],
		];
		for (const [name, run] of callers) {
			const list = await measured(run);
			expect(list.length, name).toBeGreaterThan(0);
			expect(total(list), name).toBeLessThan(2 * MIB);
		}

		for (const run of [
			() => devNodeTypes(database.db, DEFAULT_PROJECT, doc),
			() => editContext(database.db, DEFAULT_PROJECT, doc, []),
		]) {
			const devReads = (await measured(run)).filter((r) => r.text.includes("jsonb_array_elements"));
			expect(devReads).toHaveLength(1);
			const names = (devReads[0]?.rows ?? []).map((row) =>
				Array.isArray(row) ? row[0] : (row as { name: string }).name,
			);
			expect(new Set(names)).toEqual(referenced);
		}
	}, 60_000);
});

interface DevPackage {
	name: string;
	source: string;
	metadata: Record<string, unknown> | null;
}

function random(seed: number) {
	let x = seed;
	return () => {
		x = (x * 1103515245 + 12345) % 2 ** 31;
		return x / 2 ** 31;
	};
}

function randomInfo(next: () => number, i: number): Record<string, unknown> {
	const pick = <T>(choices: readonly T[]): T => choices[Math.floor(next() * choices.length)] as T;
	const info: Record<string, unknown> = { os: "linux", arch: "x86_64" };
	if (next() < 0.8) info.agent_version = `1.${i}.0`;
	if (next() < 0.8) info.slots = Math.floor(next() * 64);
	const installed = pick(["missing", "empty", "some"] as const);
	if (installed === "empty") info.installed_packages = [];
	if (installed === "some") info.installed_packages = [{ name: `p${i}`, version: "1" }];
	const dev = pick(["missing", "empty", "some"] as const);
	if (dev === "empty") info.dev_packages = [];
	if (dev === "some") {
		const list: DevPackage[] = [];
		const count = 1 + Math.floor(next() * 3);
		for (let k = 0; k < count; k++) {
			const metadata = pick([
				null,
				{ name: `d${k}` },
				{ name: `d${k}`, nodes: [{ name: `n${i}-${k}`, inputs: [], outputs: [] }] },
			]);
			list.push({ name: pick([`d${k}`, "d0"]), source: `/src/${i}/${k}`, metadata });
		}
		info.dev_packages = list;
	}
	if (next() < 0.6)
		info.peer = { port: 7000 + i, public_address: "", listen_error: pick(["", "x"]) };
	if (next() < 0.6) info.source_address = `10.0.0.${i}`;
	if (next() < 0.5) info.capabilities = [{ name: "peer", version: 1 }];
	return info;
}

const byName = <T extends { name: string }>(rows: readonly T[]) =>
	[...rows].sort((a, b) => a.name.localeCompare(b.name));

describe("按用途读到的 Agent 信息", () => {
	const names: string[] = [];

	beforeAll(async () => {
		const next = random(1188);
		for (let i = 0; i < 24; i++) {
			const name = `agent-${i}`;
			names.push(name);
			await register(
				OTHER,
				name,
				randomInfo(next, i),
				i % 3 === 0 ? "offline" : "online",
				i % 5 === 0 ? AT : null,
			);
		}
		await register(DEFAULT_PROJECT, "agent-1", {
			agent_version: "9.9.9",
			os: "linux",
			arch: "x86_64",
			slots: 99,
			dev_packages: [{ name: "d0", source: "/elsewhere", metadata: { name: "elsewhere" } }],
		});
	});

	const reference = async (project: ProjectId) => {
		const rows = await database.db.select().from(agents).where(eq(agents.projectId, project));
		return rows.map((row) => ({ ...row, info: row.info as AgentInfo }));
	};

	it("按用途读到的 Agent 信息和登记的一致", async () => {
		// 1188-R2
		const all = await reference(OTHER);
		const some = [...names.filter((_, i) => i % 2 === 0), "missing", "big-0"];
		const chosen = all.filter((row) => some.includes(row.name));
		const devPackages = (info: AgentInfo) => (info.dev_packages ?? []) as DevPackage[];
		// 缺键是「从没上报过」（null），空列表是「确实没有」（#1215）。
		const reported = (info: AgentInfo): DevPackage[] | null =>
			info.dev_packages === undefined ? null : devPackages(info);

		expect((await agentNames(database.db, OTHER)).sort()).toEqual(all.map((r) => r.name).sort());

		for (const list of [some, []]) {
			const rows = list.length === 0 ? [] : chosen;
			expect(byName(await agentStates(database.db, OTHER, list))).toEqual(
				byName(rows.map((r) => ({ name: r.name, status: r.status, disabledAt: r.disabledAt }))),
			);
			expect(byName(await agentSlots(database.db, OTHER, list))).toEqual(
				byName(rows.map((r) => ({ name: r.name, slots: r.info.slots ?? null }))),
			);
			expect(byName(await agentReferenceInfo(database.db, OTHER, list))).toEqual(
				byName(
					rows.map((r) => ({
						name: r.name,
						info: Object.fromEntries(
							(["agent_version", "peer", "source_address"] as const)
								.filter((key) => r.info[key] !== undefined)
								.map((key) => [key, r.info[key]]),
						),
					})),
				),
			);
			expect(byName(await agentDevNodes(database.db, OTHER, list))).toEqual(
				byName(
					rows.map((r) => ({
						name: r.name,
						status: r.status,
						devPackages:
							reported(r.info)?.map((p) => ({
								name: p.name,
								nodes: p.metadata?.nodes ?? null,
							})) ?? null,
					})),
				),
			);
		}

		const devNames = (rows: typeof all) =>
			byName(
				rows.map((r) => ({
					name: r.name,
					status: r.status,
					devNames: reported(r.info)?.map((p) => p.name) ?? null,
				})),
			);
		expect(byName(await agentDevNames(database.db, OTHER))).toEqual(devNames(all));
		expect(byName(await agentDevNames(database.db, OTHER, some))).toEqual(devNames(chosen));
		expect(await agentDevNames(database.db, OTHER, [])).toEqual([]);

		for (const row of [...all, { name: "missing", info: {} as AgentInfo }]) {
			for (const pkg of ["d0", "d1", "d2", "none"]) {
				expect(await agentDevPackageMetadata(database.db, OTHER, row.name, pkg)).toEqual(
					devPackages(row.info).find((p) => p.name === pkg)?.metadata ?? null,
				);
			}
		}
	}, 60_000);
});

describe("开发包清单的三态（#1215）", () => {
	const base = { agent_version: "1.0.0", os: "linux", arch: "x86_64", slots: 4 };
	const names = ["tri-unknown", "tri-empty", "tri-known"];

	beforeAll(async () => {
		await register(DEFAULT_PROJECT, "tri-unknown", base);
		await register(DEFAULT_PROJECT, "tri-empty", { ...base, dev_packages: [] });
		await register(DEFAULT_PROJECT, "tri-known", {
			...base,
			dev_packages: [
				{ name: "demo-dev", source: "/src/demo-dev", metadata: { nodes: [{ name: "ping" }] } },
			],
		});
	});

	it("缺键是未知（null）、空列表是确实没有（[]）、非空是这份清单", async () => {
		expect(byName(await agentDevNames(database.db, DEFAULT_PROJECT, names))).toEqual([
			{ name: "tri-empty", status: "online", devNames: [] },
			{ name: "tri-known", status: "online", devNames: ["demo-dev"] },
			{ name: "tri-unknown", status: "online", devNames: null },
		]);
		expect(byName(await agentDevNodes(database.db, DEFAULT_PROJECT, names))).toEqual([
			{ name: "tri-empty", status: "online", devPackages: [] },
			{
				name: "tri-known",
				status: "online",
				devPackages: [{ name: "demo-dev", nodes: [{ name: "ping" }] }],
			},
			{ name: "tri-unknown", status: "online", devPackages: null },
		]);
	});

	it("从没上报过的在线 Agent 不阻断派发（不知道就不拦）", async () => {
		const doc = (agent: string) =>
			({
				default_agent: agent,
				nodes: [
					{ id: "entry", kind: "entry", params: [] },
					{ id: "p", kind: "package", package: "demo-dev", node: "ping", inputs: {} },
				],
				edges: [{ from: "entry", to: "p", kind: "chain" }],
				packages: { "demo-dev": "dev" },
			}) as unknown as StoredOrchestrationDocument;
		expect(await checkDevPackagesLoaded(database.db, DEFAULT_PROJECT, doc("tri-unknown"))).toEqual(
			[],
		);
		// 上报过、确实没有加载的在线 Agent 才阻断。
		expect(
			(await checkDevPackagesLoaded(database.db, DEFAULT_PROJECT, doc("tri-empty"))).map(
				(p) => p.code,
			),
		).toEqual(["dev_package_not_loaded"]);
	});
});

const SRC = join(import.meta.dirname, "../src");

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sourceFiles(path);
		return entry.name.endsWith(".ts") ? [path] : [];
	});
}

function closing(source: string, open: number): number {
	let depth = 0;
	for (let i = open; i < source.length; i++) {
		if (source[i] === "(") depth++;
		else if (source[i] === ")" && --depth === 0) return i;
	}
	return source.length;
}

/** 整份读出 Agent 登记信息的地方：所在函数的名字。 */
function wholeInfoReads(source: string): string[] {
	const found: number[] = [];
	for (const match of source.matchAll(/\.select\s*\(/g)) {
		const open = (match.index ?? 0) + match[0].length - 1;
		const end = closing(source, open);
		if (!/^\)\s*\.from\(\s*agents\s*\)/.test(source.slice(end))) continue;
		const args = source.slice(open + 1, end);
		const bare = args.replace(/`[^`]*`/g, "``");
		if (
			args.trim() === "" ||
			/\bagents\.info\b/.test(bare) ||
			/`\s*\$\{agents\.info\}\s*`/.test(args)
		)
			found.push(match.index ?? 0);
	}
	for (const pattern of [
		/getTableColumns\(\s*agents\s*\)/g,
		/\bquery\.agents\b/g,
		/select\s+(?:\*|[^;`'"]*\binfo\b[^;`'"]*)\s+from\s+agents\b/gi,
	]) {
		for (const match of source.matchAll(pattern)) found.push(match.index ?? 0);
	}
	return found.map((at) => {
		const before = source.slice(0, at);
		const fn = [
			...before.matchAll(
				/^\t?(?:export )?(?:async )?(?:function )?#?(?!(?:if|for|while|switch|catch|return)\b)(\w+)\s*[(<]/gm,
			),
		].at(-1);
		return fn?.[1] ?? "";
	});
}

describe("整份读 Agent 登记信息的地方", () => {
	it("除了 Agent 列表和详情，别处不整份读 Agent 的登记信息", () => {
		// 1188-R3
		expect(wholeInfoReads("async f() { return db.select().from(agents); }")).toEqual(["f"]);
		expect(
			wholeInfoReads("async g() { return db.select({ info: agents.info }).from(agents); }"),
		).toEqual(["g"]);
		expect(
			wholeInfoReads(
				"async h() { return db.select({ s: sql`${agents.info} ->> 'slots'` }).from(agents); }",
			),
		).toEqual([]);
		expect(
			wholeInfoReads("async k() { return db.select({ name: agents.name }).from(agents); }"),
		).toEqual([]);

		const found = sourceFiles(SRC).flatMap((path) =>
			wholeInfoReads(readFileSync(path, "utf8")).map(
				(fn) => `${relative(SRC, path).replaceAll("\\", "/")}:${fn}`,
			),
		);
		expect(found.sort()).toEqual(["agents/agent-hub.ts:find", "agents/agent-hub.ts:list"]);
	});
});

describe("历史上报的槽位数", () => {
	const HISTORY = "delta" as ProjectId;
	const reported: Record<string, number | undefined> = {
		small: 4,
		"int-edge": 2 ** 31 - 1,
		"over-int": 2 ** 31,
		"uint-max": 0xffff_ffff,
		unreported: undefined,
	};
	const names = Object.keys(reported);

	beforeAll(async () => {
		await database.pool.query(
			"insert into projects (id, display_name, created_at) values ($1, $1, $2)",
			[HISTORY, AT],
		);
		for (const [name, slots] of Object.entries(reported)) {
			await register(HISTORY, name, {
				agent_version: "1.0.0",
				os: "linux",
				arch: "x86_64",
				...(slots === undefined ? {} : { slots }),
			});
		}
	});

	it("槽位数大于有符号 32 位整数的历史数据也能读取，值不变", async () => {
		const rows = await agentSlots(database.db, HISTORY, names);
		expect(byName(rows)).toEqual(
			byName(names.map((name) => ({ name, slots: reported[name] ?? null }))),
		);
		expect(await agentSlots(database.db, HISTORY, ["over-int"])).toEqual([
			{ name: "over-int", slots: 2 ** 31 },
		]);
	});

	it("触发前的检查读到这样的槽位数时不报错，也不误报槽位不足", async () => {
		for (const agent of names) {
			const scenario = {
				default_agent: agent,
				nodes: [
					{ id: "entry", kind: "entry", params: [] },
					{ id: "p", kind: "package", package: "demo", node: "ping", inputs: {} },
				],
				edges: [{ from: "entry", to: "p", kind: "chain" }],
				packages: { demo: "1.0.0" },
			} as unknown as StoredOrchestrationDocument;
			expect(await slotShortWarnings(database.db, HISTORY, scenario), agent).toEqual([]);
		}
	});
});
