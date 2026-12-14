import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { ApiClient } from "./api-client.js";
import type { TestControlPlane } from "./test-control-plane.js";

/** 种进去的一次尝试：输入、输出（没给或 null 就是数据库里的 NULL）。 */
interface SeedAttempt {
	inputs?: Record<string, unknown> | null;
	outputs?: Record<string, unknown> | null;
}

/** 种进去的一个节点：它的各次尝试（按尝试序号 1、2、……）。 */
export interface SeedNode {
	id: string;
	attempts: SeedAttempt[];
	/** 给了就是「停止子流程」节点，要停止的子流程（子流程入口的节点 ID）；不给是 stub 包的 echo 节点。 */
	stopSubflow?: string;
}

/**
 * 直接写库种一个已经结束的运行（不经过引擎和 Agent）：主链 entry → 各节点按顺序，每个节点有 `attempts` 里的各次尝试
 * （都是成功的），输入、输出是给定的 JSON。要的是「运行里有这样大小的输入输出」，不是真的把它跑起来。
 * `entryParams`、`secretParams` 给运行的入口参数（`secretParams` 里的名字声明成 secret），读取时它们的值要打码。
 * 需要 `stub` 包已经发布（`publishPackage(cp, "stub", "1.0.0", { echo: ["text"] })`）。
 */
export async function seedRunIo(
	cp: TestControlPlane,
	nodes: SeedNode[],
	options: {
		secretParam?: { name: string; value: string };
		/** 子流程实例上声明的 secret 参数（入口之外的 secret：读取时的打码要把它也算进去）。 */
		subflowSecret?: { name: string; value: string };
		/**
		 * 子流程实例：文档里给它一个 `subflow_entry`（`name` 是链 ID），并从主链 `entry` 派发一个链实例（深度 1），
		 * 参数是 `params`（不给是 `{}`；数据库里这一列不能是 NULL）。`nodes` 是这个链实例上的节点（同主链的节点）。
		 * `startedAt` 决定链实例之间的顺序（一样时按随机的 ID）。
		 */
		subflows?: Array<{
			name: string;
			params?: Record<string, unknown>;
			nodes?: SeedNode[];
			startedAt?: string;
		}>;
		/** 写入时打码的运行（#505）：默认 false，和以前一样，读取时才打码。 */
		maskedOnWrite?: boolean;
	} = {},
): Promise<{ run: string; tasks: Record<string, string[]>; chains: Record<string, string> }> {
	const api = new ApiClient(cp);
	const params = options.secretParam
		? [{ name: options.secretParam.name, type: "string", secret: true }]
		: [];
	const document = {
		default_agent: "agent-a",
		nodes: [
			{ id: "entry", kind: "entry", params },
			...nodes.map((n) =>
				n.stopSubflow
					? { id: n.id, kind: "stop_subflow", subflow: n.stopSubflow }
					: { id: n.id, kind: "package", package: "stub", node: "echo" },
			),
			...(options.subflowSecret
				? [
						{
							id: "secret_sub",
							kind: "subflow_entry",
							name: "有秘密的子流程",
							params: [{ name: options.subflowSecret.name, type: "string", secret: true }],
						},
					]
				: []),
			...[...new Set((options.subflows ?? []).map((sub) => sub.name))]
				.filter((name) => name !== "secret_sub")
				.filter((name) => !nodes.some((n) => n.stopSubflow === name))
				.map((name) => ({ id: name, kind: "subflow_entry", name, params: [] })),
			// 子流程实例上的节点（边把它们接在这个子流程的入口后面）。
			...(options.subflows ?? []).flatMap((sub) =>
				(sub.nodes ?? []).map((n) => ({
					id: n.id,
					kind: "package",
					package: "stub",
					node: "echo",
				})),
			),
			// 「停止子流程」节点要停止的子流程（没有节点的空子流程）。
			...[...new Set(nodes.flatMap((n) => (n.stopSubflow ? [n.stopSubflow] : [])))].map((id) => ({
				id,
				kind: "subflow_entry",
				name: "回放",
				params: [],
			})),
		],
		edges: [
			...nodes.map((n, i) => ({
				from: i === 0 ? "entry" : (nodes[i - 1] as SeedNode).id,
				to: n.id,
				kind: "chain",
			})),
			...(options.subflows ?? []).flatMap((sub) =>
				(sub.nodes ?? []).map((n, i) => ({
					from: i === 0 ? sub.name : (sub.nodes?.[i - 1] as SeedNode).id,
					to: n.id,
					kind: "chain",
				})),
			),
		],
		packages: { stub: "1.0.0" },
	};
	const scenario = await api.orchestrationWith(document);
	const run = randomUUID();
	const chain = randomUUID();
	const at = "2026-01-01T00:00:00Z";
	const chainParams = options.secretParam
		? { [options.secretParam.name]: options.secretParam.value }
		: {};
	const client = new pg.Client({ connectionString: cp.database.url });
	await client.connect();
	const taskIds: Record<string, string[]> = {};
	const chains: Record<string, string> = { entry: chain };
	try {
		await client.query(
			`insert into agents (name, project_id, info, status, registered_at, last_seen_at)
			values ('agent-a', 'default', '{"agent_version":"0.5.0","os":"linux","arch":"x86_64","slots":2}', 'offline', $1, $1)
			on conflict (project_id, name) do nothing`,
			[at],
		);
		await client.query(
			`insert into runs (id, orchestration_id, orchestration_version_id, project_id, triggered_by, params, status, started_at, ended_at, masked_on_write)
			select $1, orchestration_id, id, 'default', '测试', $4::jsonb, 'success', $2, $2, $5
			from orchestration_versions where orchestration_id = $3`,
			[run, at, scenario, JSON.stringify(chainParams), options.maskedOnWrite ?? false],
		);
		await client.query(
			`insert into chain_instances (id, run_id, chain_id, depth, params, status, started_at, ended_at)
			values ($1, $2, 'entry', 0, $4::jsonb, 'success', $3, $3)`,
			[chain, run, at, JSON.stringify(chainParams)],
		);
		if (options.subflowSecret) {
			// 主链派发出来的子流程实例：它的参数里有 secret 值，但它的节点一个也没有（要的是读取时认得出这个值）。
			await client.query(
				`insert into chain_instances (id, run_id, chain_id, depth, params, status, started_at, ended_at, parent_chain_instance_id, async_node_id)
				values ($1, $2, 'secret_sub', 1, $4::jsonb, 'success', $3, $3, $5, 'entry')`,
				[
					randomUUID(),
					run,
					at,
					JSON.stringify({ [options.subflowSecret.name]: options.subflowSecret.value }),
					chain,
				],
			);
		}
		for (const sub of options.subflows ?? []) {
			const id = randomUUID();
			chains[sub.name] = id;
			await client.query(
				`insert into chain_instances (id, run_id, chain_id, depth, params, status, started_at, ended_at, parent_chain_instance_id, async_node_id)
				values ($1, $2, $3, 1, $5::jsonb, 'success', $4, $4, $6, 'entry')`,
				[id, run, sub.name, sub.startedAt ?? at, JSON.stringify(sub.params ?? {}), chain],
			);
			for (const node of sub.nodes ?? []) {
				taskIds[`${sub.name}/${node.id}`] = [];
				for (const [i, attempt] of node.attempts.entries()) {
					const taskId = randomUUID();
					taskIds[`${sub.name}/${node.id}`]?.push(taskId);
					await client.query(
						`insert into tasks (id, run_id, project_id, chain_instance_id, node_id, attempt, agent_name, status, queued_at, started_at, ended_at, inputs, outputs)
						values ($1, $2, (select project_id from runs where id = $2), $3, $4, $5, 'agent-a', 'success', $6, $6, $6, $7::jsonb, $8::jsonb)`,
						[
							taskId,
							run,
							id,
							node.id,
							i + 1,
							sub.startedAt ?? at,
							attempt.inputs == null ? null : JSON.stringify(attempt.inputs),
							attempt.outputs == null ? null : JSON.stringify(attempt.outputs),
						],
					);
				}
			}
		}
		for (const node of nodes) {
			taskIds[node.id] = [];
			for (const [i, attempt] of node.attempts.entries()) {
				const id = randomUUID();
				taskIds[node.id]?.push(id);
				await client.query(
					`insert into tasks (id, run_id, project_id, chain_instance_id, node_id, attempt, agent_name, status, queued_at, started_at, ended_at, inputs, outputs)
					values ($1, $2, (select project_id from runs where id = $2), $3, $4, $5, 'agent-a', 'success', $6, $6, $6, $7::jsonb, $8::jsonb)`,
					[
						id,
						run,
						chain,
						node.id,
						i + 1,
						at,
						attempt.inputs == null ? null : JSON.stringify(attempt.inputs),
						attempt.outputs == null ? null : JSON.stringify(attempt.outputs),
					],
				);
			}
		}
	} finally {
		await client.end();
	}
	return { run, tasks: taskIds, chains };
}

/**
 * 一个只有 `text` 一个键的 JSON 值，数据库里存着的 JSON 文本（`jsonb` 的文本，冒号后面有一个空格）正好是 `bytes` 个字节：
 * `{"text": "` 加内容加 `"}` 共 12 个字节，内容用 ASCII 字符凑。
 */
export function storedAs(bytes: number): { text: string } {
	if (bytes < 12) throw new Error("最小的是 12 个字节");
	return { text: "x".repeat(bytes - 12) };
}

/**
 * 和 {@link storedAs} 同样大小、同样形状，但内容**压不动**：`text` 是 base64 的随机字节，`jsonb` 的文本正好是 `bytes` 个字节。
 * `storedAs` 的重复串会被 PostgreSQL 的 TOAST 压掉（200,000 个字节实测只占 23,480 个），「存着 2 MB」就不是真的存了 2 MB；
 * 要量「大的内容有没有从数据库读出来」，种进去的必须是库里、线上都真有那么大的值。
 */
export function incompressibleAs(bytes: number): { text: string } {
	if (bytes < 12) throw new Error("最小的是 12 个字节");
	const length = bytes - 12;
	return {
		text: randomBytes(Math.ceil((length * 3) / 4))
			.toString("base64")
			.slice(0, length),
	};
}

/** 一个值写进响应的字节数（紧凑的 JSON：冒号后面没有空格）。 */
export const writtenBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
