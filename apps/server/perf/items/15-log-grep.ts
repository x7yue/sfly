// 负载：运行日志按关键字搜索（#459）在 100 万行上的耗时和每页的读取量。
// 日志是每个任务一个只追加的 JSONL 文件，不是数据库里的表：搜索由控制面按行扫文件，没有也不需要有索引（建索引要先立表、
// 再为已有的日志补一遍，而逐行搜索的代价本来就被每页的扫描量上限收住）。这一项量两件事：
// 1. 按运行读一页多久（运行监控的日志面板和 `sfly run logs --grep` 走的是同一条路）：常见关键字（每行都有）、中频
//    （每 1000 行一处）、稀有（只在最早的三行里），以及不搜索时的一页作基线；
// 2. 每页真的只读这么多（任务级接口的 `start` / `end` 是字节偏移，能精确说出一页扫了哪些字节）：一页不超过
//    `SCAN_LIMIT`（8 MiB）加一个读取块；走完整个文件时各页扫过的字节首尾相接，正好是文件大小。
// 100 万行是 10 个任务各 10 万个，时间挨着（一条链上的 10 个节点），一行约 150 字节、合计约 150 MiB。
// 稀有关键字在最前面，读完它要把整个运行翻一遍：页数就是「最坏情况下几次请求、多久」，这是没有索引的代价。
// 硬性断言：走一遍不漏行（找到三处）、不多行，每页读取量不超过扫描上限加一个读取块。
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { SCAN_LIMIT } from "../../src/logs/log-pages.js";
import { startSourceServer } from "../../test/support/source-server.js";
import { createTestDatabase } from "../../test/support/test-database.js";
import { definePerfItem, hard, type ItemRun, target } from "../item.js";
import { distribution } from "../latency.js";
import type { Measurement } from "../report.js";

const TASKS = 10;
const LINES_PER_TASK = 100_000;
const TOTAL_LINES = TASKS * LINES_PER_TASK;
/** 每行 text 里都有的字（常见关键字）。 */
const COMMON = "tick";
/** 每 1000 行有一处（中频关键字，一页装不下）。 */
const MEDIUM = "checkpoint";
/** 只在最早的任务的头三行里（稀有关键字，要翻完整个运行）。 */
const RARE = "very-rare-token";
const RARE_LINES = 3;
/** 每页要多少行（面板和命令行默认的量级）。 */
const LIMIT = 200;
const READS = 5;
/** 一页的读取量最多比扫描上限多一个读取块（64 KiB，见 log-pages.ts 的 CHUNK）。 */
const SCAN_SLACK = 96 * 1024;
/** 一千年前后的固定时刻：时间只用来排序，不影响测得的数值。 */
const AT = Date.UTC(2026, 0, 1);

/** 一页里用得到的字段（运行级和任务级相同）。 */
interface Page {
	lines: { text: string }[];
	before: string;
	start: number;
	end: number;
	size: number;
	reached_start: boolean;
}

/**
 * 第 `task` 个任务的第 `line` 行（1 起）的 JSONL。10 个任务排在一条链上、时间挨着，每行隔 1 毫秒。
 * 头三行是稀有关键字，每 1000 行一处中频，其余每行都有常见关键字。
 */
function lineOf(task: number, line: number): string {
	const seq = line;
	const stamp = new Date(AT + (task * LINES_PER_TASK + line)).toISOString();
	const text =
		task === 0 && line <= RARE_LINES
			? `${RARE} first line of the run #${line}`
			: line % 1000 === 0
				? `${MEDIUM} ${seq} written`
				: `${COMMON} ${seq} price=10${seq % 997}.25 qty=${seq % 53} node=stream-${task + 1}`;
	return `${JSON.stringify({ seq, time: stamp, agent_time: stamp, source: "stdout", level: "info", text })}\n`;
}

/** 写一个任务的日志文件，返回字节数。 */
async function writeLog(dir: string, task: number): Promise<number> {
	const out = createWriteStream(join(dir, `${task + 1}.jsonl`));
	let bytes = 0;
	for (let line = 1; line <= LINES_PER_TASK; line++) {
		const row = lineOf(task, line);
		bytes += Buffer.byteLength(row);
		if (!out.write(row)) await once(out, "drain");
	}
	out.end();
	await once(out, "finish");
	return bytes;
}

/** 种一个运行：`TASKS` 个任务各一个日志文件；数据库里记的字节数和序号与文件一致。 */
async function seed(databaseUrl: string, dataDir: string): Promise<{ run: string; first: string }> {
	const scenario = randomUUID();
	const version = randomUUID();
	const run = randomUUID();
	const chain = randomUUID();
	const tasks = Array.from({ length: TASKS }, () => randomUUID());
	await mkdir(join(dataDir, "logs", run), { recursive: true });
	const bytes = await Promise.all(tasks.map((_, i) => writeLog(join(dataDir, "logs", run), i)));
	const nodes = [
		{ id: "entry", kind: "entry", params: [] },
		...tasks.map((_, i) => ({ id: `n${i + 1}`, kind: "package", package: "stub", node: "echo" })),
	];
	const document = {
		default_agent: "agent-a",
		nodes,
		// 一条链：运行视图从入口顺着边走，走不到的节点不会出现在视图里（也就没有日志的流）。
		edges: nodes.slice(1).map((n, i) => ({
			from: (nodes[i] as { id: string }).id,
			to: n.id,
			kind: "chain",
		})),
		packages: { stub: "1.0.0" },
		annotations: [],
	};
	const at = new Date(AT).toISOString();
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		await client.query(
			`insert into agents (name, project_id, info, status, registered_at, last_seen_at)
			values ('agent-a', 'default', '{"agent_version":"0.5.0","os":"linux","arch":"x86_64","slots":2}', 'offline', $1, $1)
			on conflict (project_id, name) do nothing`,
			[at],
		);
		await client.query(
			"insert into orchestrations (id, project_id, name, description, head_version, created_at) values ($1, 'default', '日志搜索', '', 1, $2)",
			[scenario, at],
		);
		await client.query(
			`insert into orchestration_versions (id, orchestration_id, number, document, author, created_at)
			values ($1, $2, 1, $3, '性能测试', $4)`,
			[version, scenario, JSON.stringify(document), at],
		);
		await client.query(
			`insert into runs (id, orchestration_id, orchestration_version_id, project_id, triggered_by, params, status, started_at, ended_at)
			values ($1, $2, $3, 'default', '性能测试', '{}', 'success', $4, $4)`,
			[run, scenario, version, at],
		);
		await client.query(
			`insert into chain_instances (id, run_id, chain_id, depth, params, status, started_at, ended_at)
			values ($1, $2, 'entry', 0, '{}', 'success', $3, $3)`,
			[chain, run, at],
		);
		for (const [i, task] of tasks.entries()) {
			await client.query(
				`insert into tasks (id, run_id, project_id, chain_instance_id, node_id, attempt, agent_name, status, queued_at, started_at,
					ended_at, log_path, log_bytes, log_seq)
				values ($1, $2, 'default', $3, $4, 1, 'agent-a', 'success', $5, $5, $5, $6, $7, $8)`,
				[
					task,
					run,
					chain,
					`n${i + 1}`,
					at,
					join("logs", run, `${i + 1}.jsonl`),
					bytes[i],
					LINES_PER_TASK,
				],
			);
		}
	} finally {
		await client.end();
	}
	return { run, first: tasks[0] as string };
}

/** 读一页，返回耗时和这一页。 */
async function read(
	server: { fetch(path: string): Promise<Response> },
	path: string,
): Promise<{ ms: number; page: Page }> {
	const started = performance.now();
	const response = await server.fetch(path);
	if (!response.ok) throw new Error(`读日志 ${path}：HTTP ${response.status}`);
	const page = (await response.json()) as Page;
	return { ms: performance.now() - started, page };
}

/** 同一个请求读 `READS` 次（每次都从最新一页开始）：p50、p95 和最后一次的页。 */
async function repeat(
	server: { fetch(path: string): Promise<Response> },
	path: string,
	id: string,
) {
	const times: number[] = [];
	let page: Page | undefined;
	for (let i = 0; i < READS; i++) {
		const result = await read(server, path);
		times.push(result.ms);
		page = result.page;
	}
	const stats = distribution(times);
	if (stats === null || page === undefined) throw new Error(`${id}：没有读到页`);
	return {
		page,
		measurements: [
			{
				id: `${id}_ms`,
				label: `${labelOf(id)}：读一页 p95`,
				value: stats.p95,
				unit: "ms",
				check: target("<=", 300),
				noise: 1,
			},
			{ id: `${id}_p50_ms`, label: `${labelOf(id)}：读一页 p50`, value: stats.p50, unit: "ms" },
			{ id: `${id}_max_ms`, label: `${labelOf(id)}：读一页最慢`, value: stats.max, unit: "ms" },
		] satisfies Measurement[],
	};
}

const labelOf = (id: string) =>
	({
		plain: "不搜索",
		common: "常见关键字",
		medium: "中频关键字",
		rare: "稀有关键字的一页",
	})[id] ?? id;

export default definePerfItem({
	id: "log-grep",
	title: "运行日志按关键字搜索（100 万行，没有索引）",
	scope: "运行日志搜索",
	needsArtifacts: false,
	async run(ctx): Promise<ItemRun> {
		ctx.log("启动被测对象：独立的数据库与以 main.ts 运行的控制面");
		const database = await createTestDatabase("sfly_perf");
		ctx.defer(() => database.drop());
		const server = await startSourceServer({ databaseUrl: database.url, admin: true });
		ctx.defer(() => server.stop());
		const { run, first } = await seed(database.url, server.dataDir);
		const size = (await stat(join(server.dataDir, "logs", run, "1.jsonl"))).size;
		ctx.log(
			`种了一个运行：${TASKS} 个任务共 ${TOTAL_LINES} 行，每个文件 ${(size / 1024 / 1024).toFixed(1)} MiB`,
		);

		// 预热：第一次读要把文件和运行的 secret 都读一遍。
		const warm = await server.fetch(`/runs/${run}/logs?limit=${LIMIT}`);
		if (!warm.ok) throw new Error(`读运行日志：HTTP ${warm.status}`);
		await warm.arrayBuffer();

		const measurements: Measurement[] = [];
		const notes: string[] = [];
		const plain = await repeat(server, `/runs/${run}/logs?limit=${LIMIT}`, "plain");
		const common = await repeat(
			server,
			`/runs/${run}/logs?limit=${LIMIT}&grep=${COMMON}`,
			"common",
		);
		const medium = await repeat(
			server,
			`/runs/${run}/logs?limit=${LIMIT}&grep=${MEDIUM}`,
			"medium",
		);
		const rare = await repeat(server, `/runs/${run}/logs?limit=${LIMIT}&grep=${RARE}`, "rare");
		for (const group of [plain, common, medium, rare]) measurements.push(...group.measurements);
		notes.push(
			`一页最多 ${LIMIT} 个匹配，实际的上限是扫描量：常见关键字一页 ${common.page.lines.length} 行，` +
				`中频一页 ${medium.page.lines.length} 行、稀有的一页 ${rare.page.lines.length} 行（没有匹配）。` +
				`200 个中频匹配要扫约 ${((200 * 1000 * 150) / 1024 / 1024).toFixed(0)} MiB，而一页只有 ${SCAN_LIMIT / 1024 / 1024} MiB。`,
		);

		// 稀有：从最新处一页一页往前翻到运行的开头，量一共几页、多久、找到几处。
		const walkStarted = performance.now();
		let before: string | undefined;
		let pages = 0;
		let found = 0;
		for (;;) {
			const query = [`limit=${LIMIT}`, `grep=${RARE}`];
			if (before !== undefined) query.push(`before=${encodeURIComponent(before)}`);
			const { page } = await read(server, `/runs/${run}/logs?${query.join("&")}`);
			pages += 1;
			found += page.lines.filter((line) => line.text.includes(RARE)).length;
			if (page.reached_start) break;
			before = page.before;
		}
		const walkMs = performance.now() - walkStarted;
		measurements.push(
			{ id: "rare_walk_pages", label: "翻到运行开头一共几页", value: pages, unit: "页" },
			{
				id: "rare_walk_ms",
				label: "翻到运行开头一共多久",
				value: walkMs,
				unit: "ms",
				check: target("<=", 10_000),
				noise: 1,
			},
			{
				id: "rare_walk_found",
				label: "翻一遍找到的匹配",
				value: found,
				unit: "处",
				check: hard(">=", RARE_LINES),
			},
			{
				id: "rare_walk_extra",
				label: "多找出来的匹配（不应当有）",
				value: Math.max(0, found - RARE_LINES),
				unit: "处",
				check: hard("<=", 0),
			},
		);
		notes.push(
			`稀有关键字在运行的最前面：往前翻 ${pages} 页、${walkMs.toFixed(0)} 毫秒找到（每页约 ${(walkMs / pages).toFixed(0)} 毫秒）。` +
				"没有索引时最坏的情况就是这样：日志是文件，一页按字节偏移往前挪，游标原样带回就能接着读。" +
				`整个运行约 ${((size * TASKS) / 1024 / 1024).toFixed(0)} MiB，按每页 ${SCAN_LIMIT / 1024 / 1024} MiB 的预算算，页数和量到的一致。`,
		);

		// 任务级：每页读了哪些字节（`end - start`），走完整个文件时各页首尾相接。
		let taskBefore = size;
		let taskPages = 0;
		let scanned = 0;
		let widest = 0;
		let taskFound = 0;
		for (;;) {
			const query = new URLSearchParams({ limit: String(LIMIT), grep: RARE });
			if (taskBefore < size) query.set("before", String(taskBefore));
			const { page } = await read(server, `/tasks/${first}/logs?${query}`);
			taskPages += 1;
			scanned += page.end - page.start;
			widest = Math.max(widest, page.end - page.start);
			taskFound += page.lines.filter((line) => line.text.includes(RARE)).length;
			if (page.reached_start || page.start >= taskBefore) break;
			taskBefore = page.start;
		}
		measurements.push(
			{
				id: "task_page_widest_bytes",
				label: "任务级一页最多读多少字节",
				value: widest,
				unit: "B",
				check: hard("<=", SCAN_LIMIT + SCAN_SLACK),
			},
			{
				id: "task_walk_pages",
				label: "走完一个文件用了几个任务级页",
				value: taskPages,
				unit: "页",
			},
			{
				id: "task_walk_scanned_bytes",
				label: "走完一个文件共读多少字节",
				value: scanned,
				unit: "B",
			},
			{
				id: "task_walk_missed_bytes",
				label: "走完一个文件少读的字节（不超过一行）",
				value: Math.max(0, size - scanned),
				unit: "B",
				check: hard("<=", 1024),
			},
			{
				id: "task_walk_found",
				label: "任务级走一遍找到的匹配",
				value: taskFound,
				unit: "处",
				check: hard(">=", 1),
			},
		);
		notes.push(
			`任务级一页最多读 ${(widest / 1024).toFixed(0)} KiB 就停（扫描上限 ${SCAN_LIMIT / 1024 / 1024} MiB 加一个 64 KiB 的读取块），` +
				`${taskPages} 页读完 ${(scanned / 1024 / 1024).toFixed(1)} MiB 的文件，各页首尾相接。`,
		);

		return { measurements, notes };
	},
});
