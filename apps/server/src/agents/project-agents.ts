import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/database.js";
import { type AgentInfo, type AgentStatus, agents } from "../db/schema.js";
import type { ProjectId } from "../projects/project-id.js";

/*
 * 这个项目里的 Agent（按名字给出时只取这些名字里的）。场景的检查和触发前的预检、触发时的参数检查、
 * 派发时解析「Agent」类型的输入引用的 Agent，按名字找 Agent 都走这里的函数：别的项目的 Agent 和不存在一样
 * （ADR 0029），不会出现在结果里，它上报的开发版本声明、状态、地址也就带不进别的项目的检查结果。
 * Agent 没有「公共」一说，不像节点包有公共项目。`db` 由调用方传：在事务里读时传事务对象。
 * 每个函数只读调用方用到的部分。
 */

function inProject(project: ProjectId, names?: readonly string[]): SQL | undefined {
	return and(
		eq(agents.projectId, project),
		...(names === undefined ? [] : [inArray(agents.name, [...names])]),
	);
}

/** 这个项目里注册过的全部 Agent 的名字（不论是否在线）。 */
export async function agentNames(db: Db | Tx, project: ProjectId): Promise<string[]> {
	const rows = await db.select({ name: agents.name }).from(agents).where(inProject(project));
	return rows.map((row) => row.name);
}

/** 这几台 Agent 此刻的状态，和被停用的时间（没停用为 null）。 */
export async function agentStates(
	db: Db | Tx,
	project: ProjectId,
	names: readonly string[],
): Promise<{ name: string; status: AgentStatus; disabledAt: Date | null }[]> {
	if (names.length === 0) return [];
	return db
		.select({ name: agents.name, status: agents.status, disabledAt: agents.disabledAt })
		.from(agents)
		.where(inProject(project, names));
}

/** 这几台 Agent 最近一次上报的槽位数（上报的值可以是任何无符号 32 位整数）。 */
export async function agentSlots(
	db: Db | Tx,
	project: ProjectId,
	names: readonly string[],
): Promise<{ name: string; slots: number | null }[]> {
	if (names.length === 0) return [];
	return db
		.select({
			name: agents.name,
			slots: sql<number | null>`(${agents.info} ->> 'slots')::bigint`.mapWith(Number),
		})
		.from(agents)
		.where(inProject(project, names));
}

/** 这几台 Agent 的版本和其它 Agent 连接它用的地址。 */
export async function agentReferenceInfo(
	db: Db | Tx,
	project: ProjectId,
	names: readonly string[],
): Promise<{ name: string; info: Pick<AgentInfo, "agent_version" | "peer" | "source_address"> }[]> {
	if (names.length === 0) return [];
	return db
		.select({
			name: agents.name,
			info: sql<
				Pick<AgentInfo, "agent_version" | "peer" | "source_address">
			>`jsonb_strip_nulls(jsonb_build_object(
				'agent_version', ${agents.info} -> 'agent_version',
				'peer', ${agents.info} -> 'peer',
				'source_address', ${agents.info} -> 'source_address'))`,
		})
		.from(agents)
		.where(inProject(project, names));
}

/**
 * Agent（给出名字时只取这些）的状态和它以开发模式加载着的节点包的名字。
 * `devNames` 为 null 表示这台 Agent 从没上报过开发包清单（未知），`[]` 表示上报过、确实没有（#1215）。
 */
export async function agentDevNames(
	db: Db | Tx,
	project: ProjectId,
	names?: readonly string[],
): Promise<{ name: string; status: AgentStatus; devNames: string[] | null }[]> {
	if (names !== undefined && names.length === 0) return [];
	return db
		.select({
			name: agents.name,
			status: agents.status,
			devNames: sql<string[] | null>`case when ${agents.info} ? 'dev_packages'
				then jsonb_path_query_array(${agents.info}, '$.dev_packages[*].name')
				else null end`,
		})
		.from(agents)
		.where(inProject(project, names));
}

/**
 * 这几台 Agent 的状态和它以开发模式加载着的每个节点包上报的节点类型。
 * `devPackages` 为 null 表示这台 Agent 从没上报过开发包清单（未知），`[]` 表示上报过、确实没有（#1215）。
 */
export async function agentDevNodes(
	db: Db | Tx,
	project: ProjectId,
	names: readonly string[],
): Promise<
	{
		name: string;
		status: AgentStatus;
		devPackages: { name: string; nodes: unknown }[] | null;
	}[]
> {
	if (names.length === 0) return [];
	return db
		.select({
			name: agents.name,
			status: agents.status,
			devPackages: sql<
				{ name: string; nodes: unknown }[] | null
			>`case when ${agents.info} ? 'dev_packages' then coalesce((
				select jsonb_agg(jsonb_build_object('name', p -> 'name', 'nodes', p -> 'metadata' -> 'nodes') order by i)
				from jsonb_array_elements(case when jsonb_typeof(${agents.info} -> 'dev_packages') = 'array'
					then ${agents.info} -> 'dev_packages' else '[]'::jsonb end) with ordinality as e(p, i)
			), '[]'::jsonb) else null end`,
		})
		.from(agents)
		.where(inProject(project, names));
}

/** 这台 Agent 以开发模式加载的这个节点包上报的元信息；没有加载、或者上报的不是 JSON 对象时为 null。 */
export async function agentDevPackageMetadata(
	db: Db | Tx,
	project: ProjectId,
	name: string,
	pkg: string,
): Promise<Record<string, unknown> | null> {
	const [row] = await db
		.select({
			metadata: sql<Record<string, unknown> | null>`jsonb_path_query_first(${agents.info},
				'$.dev_packages[*] ? (@.name == $pkg).metadata', jsonb_build_object('pkg', ${pkg}::text))`,
		})
		.from(agents)
		.where(inProject(project, [name]));
	return row?.metadata ?? null;
}
