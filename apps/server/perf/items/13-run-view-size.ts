// 负载：运行视图的大小有上界（docs/ARCHITECTURE.md §7.6「运行视图」，#633）。
// 以前运行视图一次返回这次运行所有任务的输入和输出，个数没有上限（每个本来有 1 MiB 的上限）：60 个任务各有接近上限的输出时，
// 一次响应 172 MB，读一次 1.15 秒，事件循环一次被占住 338 毫秒，事件流每次状态变化再推一份。现在单个超过 16 KiB 的只给大小，
// 整份视图内联的合计不超过 1 MiB。这一项在独立的数据库和以 `main.ts` 运行的控制面上量这件事（不需要 release Agent 和打包产物）：
// 直接写库种一个运行（60 个任务，每个任务的输入、输出各是 1000000 个字符），再读它。
// 硬性断言：响应体不超过 2 MiB（内联上限 1 MiB 加上视图本身），事件流里第一条 `run` 事件也是；被省略的内容用 `GET /tasks/:id/io`
// 取回来和种进去的一样。
// 子流程实例的参数是同一个形状（#735）：再种一个运行，30 个子流程实例各有 1 MiB 的参数（写入时打码的运行，大参数不从数据库读出来），
// 响应体同样不超过 2 MiB（内联的参数和输入输出用同一个合计），被省略的参数用 `GET /runs/:id/chains/:chain/params` 取回来和种进去的一样。
// 读一次的耗时是软目标（p95，没达到照实写）；读的过程中同时发出的小请求的最长等待只记录、不比目标：它量到的是探测方法自己的延迟，
// 和大读无关（没有并发的大读时同样的小请求也要等差不多久；审查用别的客户端直接请求只要 1 毫秒）。事件循环被占住多久的正经量法在
// 控制面进程里量（#736）。控制面的内存增长也只记录。
import { randomUUID } from "node:crypto";
import pg from "pg";
import { startSourceServer } from "../../test/support/source-server.js";
import { createTestDatabase } from "../../test/support/test-database.js";
import { definePerfItem, hard, type ItemRun, target } from "../item.js";
import { distribution } from "../latency.js";
import { CONTROL_PLANE, usageMeasurements } from "../measure.js";
import type { Measurement } from "../report.js";
import { sampleProcess, sleep } from "../stack.js";

const TASKS = 60;
/** 每个任务的输入、输出各多少个字符（接近每个值 1 MiB 的上限）。 */
const VALUE_CHARS = 1_000_000;
/** 子流程实例的个数和每个实例参数的字符数（#735）。 */
const CHAINS = 30;
const PARAM_CHARS = 1_000_000;
const READS = 5;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

/**
 * 读事件流，量第一条 `event: run` 那一块的字节数（含结尾的空行）。边读边量，不把整条留在内存里
 * （改之前这一块有一百多 MB，对整个字符串反复查找会慢到读不完）。
 */
async function runEventBytes(stream: Response): Promise<number> {
	const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
	const decoder = new TextDecoder();
	const deadline = Date.now() + 30_000;
	const START = "event: run\n";
	let tail = ""; // 还没找到起点时，上一段的末尾（起点可能跨两段）
	let counting = false;
	let previous = ""; // 开始数以后，上一段的最后一个字符（结尾的空行可能跨两段）
	let bytes = 0;
	try {
		while (Date.now() < deadline) {
			const { value, done } = await reader.read();
			if (done) break;
			let piece = decoder.decode(value, { stream: true });
			if (!counting) {
				const text = tail + piece;
				const start = text.indexOf(START);
				if (start < 0) {
					tail = text.slice(-(START.length - 1));
					continue;
				}
				counting = true;
				piece = text.slice(start);
			}
			const end = (previous + piece).indexOf("\n\n");
			if (end >= 0) {
				return bytes + Buffer.byteLength(piece.slice(0, end + 2 - previous.length));
			}
			bytes += Buffer.byteLength(piece);
			previous = piece.slice(-1);
		}
	} finally {
		await reader.cancel();
	}
	throw new Error("事件流里没有读到完整的 run 事件");
}

/** 种一个已经结束的运行：`tasks` 个节点各有一次成功的尝试，输入、输出各是 `chars` 个字符。 */
async function seedRun(databaseUrl: string, tasks: number, chars: number): Promise<string> {
	const scenario = randomUUID();
	const version = randomUUID();
	const run = randomUUID();
	const chain = randomUUID();
	const at = "2026-01-01T00:00:00Z";
	const nodes = [
		{ id: "entry", kind: "entry", params: [] },
		...Array.from({ length: tasks }, (_, i) => ({
			id: `n${i + 1}`,
			kind: "package",
			package: "stub",
			node: "echo",
		})),
	];
	const document = {
		default_agent: "agent-a",
		nodes,
		edges: nodes
			.slice(1)
			.map((n, i) => ({ from: (nodes[i] as { id: string }).id, to: n.id, kind: "chain" })),
		packages: { stub: "1.0.0" },
		annotations: [],
	};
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
			"insert into orchestrations (id, project_id, name, description, head_version, created_at) values ($1, 'default', '运行视图大小', '', 1, $2)",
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
		await client.query(
			`insert into tasks (id, run_id, project_id, chain_instance_id, node_id, attempt, agent_name, status, queued_at, started_at, ended_at, inputs, outputs)
			select gen_random_uuid(), $1, 'default', $2, 'n' || g, 1, 'agent-a', 'success', $3::timestamptz, $3::timestamptz, $3::timestamptz,
				jsonb_build_object('text', repeat('x', $4::int)), jsonb_build_object('text', repeat('y', $4::int))
			from generate_series(1, $5::int) g`,
			[run, chain, at, chars, tasks],
		);
	} finally {
		await client.end();
	}
	return run;
}

/**
 * 种一个已经结束的运行：主链什么都没有，`chains` 个子流程实例各有一次参数（`chars` 个字符），写入时打码（#505，现在的运行都是）。
 * 要的是「运行里有这么多这么大的子流程实例参数」。
 *
 * 参数是重复的字符，PostgreSQL 会压缩存储；这里不影响结论：响应大小按存着的大小（`octet_length(params::text)`，逻辑长度）判，
 * 写入时打码的运行在视图里根本不读这份参数，读全文时数据库解压后返回的仍是 `chars` 个字符，断言比的也是这个。
 */
async function seedSubflowRun(databaseUrl: string, chains: number, chars: number): Promise<string> {
	const scenario = randomUUID();
	const version = randomUUID();
	const run = randomUUID();
	const entry = randomUUID();
	const at = "2026-01-01T00:00:00Z";
	const document = {
		default_agent: "agent-a",
		nodes: [
			{ id: "entry", kind: "entry", params: [] },
			...Array.from({ length: chains }, (_, i) => ({
				id: `sub${i + 1}`,
				kind: "subflow_entry",
				name: `子流程 ${i + 1}`,
				params: [],
			})),
		],
		edges: [],
		packages: { stub: "1.0.0" },
		annotations: [],
	};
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
			"insert into orchestrations (id, project_id, name, description, head_version, created_at) values ($1, 'default', '子流程实例参数大小', '', 1, $2)",
			[scenario, at],
		);
		await client.query(
			`insert into orchestration_versions (id, orchestration_id, number, document, author, created_at)
			values ($1, $2, 1, $3, '性能测试', $4)`,
			[version, scenario, JSON.stringify(document), at],
		);
		await client.query(
			`insert into runs (id, orchestration_id, orchestration_version_id, project_id, triggered_by, params, status, started_at, ended_at, masked_on_write)
			values ($1, $2, $3, 'default', '性能测试', '{}', 'success', $4, $4, true)`,
			[run, scenario, version, at],
		);
		await client.query(
			`insert into chain_instances (id, run_id, chain_id, depth, params, status, started_at, ended_at)
			values ($1, $2, 'entry', 0, '{}', 'success', $3, $3)`,
			[entry, run, at],
		);
		await client.query(
			`insert into chain_instances (id, run_id, chain_id, depth, params, status, started_at, ended_at, parent_chain_instance_id, async_node_id)
			select gen_random_uuid(), $1, 'sub' || g, 1, jsonb_build_object('text', repeat('p', $2::int)), 'success',
				$3::timestamptz + (g || ' seconds')::interval, $3::timestamptz + (g || ' seconds')::interval, $4, 'entry'
			from generate_series(1, $5::int) g`,
			[run, chars, at, entry, chains],
		);
	} finally {
		await client.end();
	}
	return run;
}

export default definePerfItem({
	id: "run-view-size",
	title: "运行视图的大小有上界（60 个任务各有 1 MiB 的输入输出）",
	scope: "运行视图",
	needsArtifacts: false,
	async run(ctx): Promise<ItemRun> {
		ctx.log("启动被测对象：独立的数据库与以 main.ts 运行的控制面");
		const database = await createTestDatabase("sfly_perf");
		ctx.defer(() => database.drop());
		// 带初始管理员并登录：没有登录读不了运行视图（401），那时响应体很小，「有上界」的断言会白白通过。
		const server = await startSourceServer({ databaseUrl: database.url, admin: true });
		ctx.defer(() => server.stop());
		const big = await seedRun(database.url, TASKS, VALUE_CHARS);
		const small = await seedRun(database.url, 1, 100);
		const subflows = await seedSubflowRun(database.url, CHAINS, PARAM_CHARS);
		ctx.log(
			`种了一个运行：${TASKS} 个任务，输入、输出各 ${VALUE_CHARS} 个字符；另一个运行：${CHAINS} 个子流程实例，参数各 ${PARAM_CHARS} 个字符`,
		);

		// 预热。
		const warmup = await server.fetch(`/runs/${big}`);
		if (!warmup.ok) throw new Error(`读运行视图：HTTP ${warmup.status}`);
		await warmup.arrayBuffer();
		const serverSampler = sampleProcess(server.child.pid as number);

		const times: number[] = [];
		const stalls: number[] = [];
		let bodyBytes = 0;
		for (let i = 0; i < READS; i++) {
			// 读大的视图的同时，每 5 毫秒发一个小请求：它的等待就是控制面的事件循环被占住的时间。
			let reading = true;
			const probes: number[] = [];
			const prober = (async () => {
				while (reading) {
					const started = performance.now();
					await (await server.fetch(`/runs/${small}`)).arrayBuffer();
					probes.push(performance.now() - started);
					await sleep(5);
				}
			})();
			const started = performance.now();
			const response = await server.fetch(`/runs/${big}`);
			if (!response.ok) throw new Error(`读运行视图：HTTP ${response.status}`);
			const body = await response.arrayBuffer();
			times.push(performance.now() - started);
			reading = false;
			await prober;
			bodyBytes = Math.max(bodyBytes, body.byteLength);
			stalls.push(Math.max(...probes));
		}

		// 子流程实例的参数（#735）：读一次视图、量响应体，再取第一个和最后一个被省略的参数的全 text。
		let subflowBodyBytes = 0;
		let subflowMismatched = 0;
		for (let i = 0; i < READS; i++) {
			const response = await server.fetch(`/runs/${subflows}`);
			if (!response.ok) throw new Error(`读运行视图：HTTP ${response.status}`);
			subflowBodyBytes = Math.max(subflowBodyBytes, (await response.arrayBuffer()).byteLength);
		}
		const subflowView = (await (await server.fetch(`/runs/${subflows}`)).json()) as {
			chains: Array<{ id: string; chain_id: string; params_omitted_bytes: number | null }>;
		};
		const subflowChains = subflowView.chains.filter((c) => c.chain_id !== "entry");
		if (subflowChains.length !== CHAINS) {
			throw new Error(`运行视图里有 ${subflowChains.length} 个子流程实例，种进去的是 ${CHAINS} 个`);
		}
		for (const chain of [subflowChains[0], subflowChains.at(-1)]) {
			if (!chain) {
				subflowMismatched++;
				continue;
			}
			const full = (await (
				await server.fetch(`/runs/${subflows}/chains/${chain.id}/params`)
			).json()) as { params: { text?: string } };
			if (full.params.text !== "p".repeat(PARAM_CHARS)) subflowMismatched++;
			if (chain.params_omitted_bytes === null) subflowMismatched++;
		}

		// 事件流里的第一条 `run`：连上时推送一整份视图（前面有 `retry:`、`time` 等块，按空行分块，量 `event: run` 的那一块）。
		const stream = await server.fetch(`/runs/${big}/events`, {
			headers: { accept: "text/event-stream" },
		});
		const firstEventBytes = await runEventBytes(stream);

		// 被省略的内容取回来和种进去的一样（第一个、最后一个任务）。
		const view = (await (await server.fetch(`/runs/${big}`)).json()) as {
			chains: Array<{
				nodes: Array<{
					attempts: Array<{
						task_id: string;
						outputs: unknown;
						outputs_omitted_bytes: number | null;
					}>;
				}>;
			}>;
		};
		const attempts = (view.chains[0]?.nodes ?? []).flatMap((n) => n.attempts);
		// 种的运行读不出任务（场景文档不合规矩时视图里没有节点）：硬性断言会白白通过，所以先确认读到了种进去的任务。
		if (attempts.length !== TASKS) {
			throw new Error(
				`运行视图里有 ${attempts.length} 个任务，种进去的是 ${TASKS} 个：种的场景文档读不出链`,
			);
		}
		const omitted = attempts.filter((a) => typeof a.outputs_omitted_bytes === "number");
		let mismatched = 0;
		for (const attempt of [omitted[0], omitted.at(-1)]) {
			if (!attempt) {
				mismatched++;
				continue;
			}
			const io = (await (await server.fetch(`/tasks/${attempt.task_id}/io`)).json()) as {
				outputs: { text?: string } | null;
			};
			if (io.outputs?.text !== "y".repeat(VALUE_CHARS)) mismatched++;
		}

		const read = distribution(times);
		const usage = usageMeasurements(await serverSampler.stop(), CONTROL_PLANE, {
			rssMb: 20,
			cpuPercent: 5,
		});
		const measurements: Measurement[] = [
			{
				id: "body_bytes",
				label: `运行视图的响应体（${TASKS} 个任务各有 ${VALUE_CHARS} 个字符的输入、输出）`,
				value: bodyBytes,
				unit: "B",
				check: hard("<=", MAX_BODY_BYTES),
			},
			{
				id: "first_event_bytes",
				label: "事件流连上时的第一条 run 事件",
				value: firstEventBytes,
				unit: "B",
				check: hard("<=", MAX_BODY_BYTES),
			},
			{
				id: "omitted_mismatch",
				label: "被省略的输出用 /tasks/:id/io 取回来和种进去的不一样的个数",
				value: mismatched,
				unit: "个",
				check: hard("<=", 0),
			},
			{
				id: "omitted_tasks",
				label: "被省略输出的任务数（至少有一个，否则没有量到省略）",
				value: omitted.length,
				unit: "个",
				check: hard(">=", 1),
			},
			{
				id: "subflow_body_bytes",
				label: `运行视图的响应体（${CHAINS} 个子流程实例各有 ${PARAM_CHARS} 个字符的参数）`,
				value: subflowBodyBytes,
				unit: "B",
				check: hard("<=", MAX_BODY_BYTES),
			},
			{
				id: "subflow_mismatch",
				label:
					"子流程实例的参数（第一个和最后一个被省略的）取回全文后和种进去的不一样的个数，以及没被省略的个数",
				value: subflowMismatched,
				unit: "个",
				check: hard("<=", 0),
			},
			{
				id: "read_p95_ms",
				label: "读一次运行视图的耗时（p95）",
				value: read?.p95 ?? 0,
				unit: "ms",
				noise: 50,
				check: target("<=", 300),
			},
			{
				id: "max_stall_ms",
				label: "读运行视图时同时发出的小请求的最长等待（只记录：量到的是探测方法自己的延迟，#736）",
				value: Math.max(...stalls),
				unit: "ms",
			},
			usage.peak,
			usage.growth,
		];
		return {
			measurements,
			notes: [
				`读 ${READS} 次，响应体最大 ${(bodyBytes / 1048576).toFixed(2)} MiB；改之前同样的运行是 172 MB、读一次 1.15 秒、事件循环一次被占住 338 毫秒（#633）。`,
				`子流程实例的参数：${CHAINS} 个实例各有 ${PARAM_CHARS} 个字符时响应体最大 ${(subflowBodyBytes / 1048576).toFixed(2)} MiB；改之前同样形状的运行一次响应 30 MB（#735）。`,
			],
		};
	},
});
