// 按契约遍历只读接口（#464、#503）：契约里每个声明为只读的 GET 接口读一遍、每个 SSE 接口连一次、每个非 GET 的只读接口调一次，
// 响应（包括拒绝的）交给调用方检查。
// 不自己维护清单：新增的接口自动在里面；路径参数没见过的组合直接报错，要在 {@link fillPath} 里补上取值。
import { httpContract, NON_GET_READS } from "@sfly/schema";
import { expect } from "vitest";
import { eventually } from "./eventually.js";
import { SseClient } from "./sse-client.js";
import type { TestControlPlane } from "./test-control-plane.js";

/** 路径参数用的 ID：场景、运行、任务、预设。 */
export interface SweepIds {
	scenario: string;
	run: string;
	task: string;
	preset: string;
	/** 链实例（`/runs/:id/chains/:chain/params`）；不给就从运行视图里取第一个链实例。 */
	chain?: string;
}

/** 读不到链实例时用的 ID：格式对、读不到，走拒绝的那一路。 */
const MISSING_CHAIN = "00000000-0000-4000-8000-00000000dead";

/**
 * 路径里有链实例的接口用哪个 ID：给了就用；没给就从运行视图里取第一个链实例（运行读不到时用 {@link MISSING_CHAIN}）。
 * 取真的那个，这个出口才会真的读出内容交给 `check`，否则只查了个 404。
 */
const chainOf = async (cp: TestControlPlane, ids: SweepIds): Promise<string> => {
	if (ids.chain) return ids.chain;
	const res = await cp.fetch(`/runs/${ids.run}`);
	if (res.status !== 200) return MISSING_CHAIN;
	const view = (await res.json()) as { chains?: Array<{ id?: string }> };
	return view.chains?.[0]?.id ?? MISSING_CHAIN;
};

/** 路径参数填什么：看路径的前缀和参数名；没见过的组合直接报错，新接口要在这里补上取值。 */
const fillPath = (path: string, ids: SweepIds) =>
	path.replace(/:([A-Za-z]+)|\*$/g, (_, name?: string) => {
		if (name === undefined) return "x";
		if (name === "id") {
			if (path.startsWith("/orchestrations/")) return ids.scenario;
			if (path.startsWith("/runs/")) return ids.run;
			if (path.startsWith("/tasks/")) return ids.task;
		}
		const others: Record<string, string> = {
			presetId: ids.preset,
			number: "1",
			a: "1",
			b: "1",
			version: "1.0.0",
			name: "stub",
			node: "echo",
			arch: "x86_64",
			filename: "x",
			page: "x",
			skill: "x",
			file: "x",
			// 简单索引里的包（PEP 503）；路径里的项目（`/projects/:project/…`）。
			package: "stub",
			project: "default",
			// 链实例（`/runs/:id/chains/:chain/params`）：由 {@link chainOf} 取真的那个。
			chain: ids.chain ?? MISSING_CHAIN,
		};
		const found = others[name];
		if (found === undefined) {
			throw new Error(
				`${path} 的路径参数 :${name} 没有取值：到 test/support/read-sweep.ts 的 fillPath 里补上`,
			);
		}
		return found;
	});

/** 检查一个出口的响应：`what` 是哪个接口，`text` 是响应的全文（流是收到的全部消息），`status` 是状态码。 */
export type SweepCheck = (what: string, text: string, status: number) => void;

/**
 * 按契约声明的 effect 遍历（#464）：GET 一定是只读；非 GET 的只读接口（登记在 NON_GET_READS）要请求体，见 {@link sweepNonGetReads}。
 * 每个 GET 接口（SSE 除外）读一遍，响应交给 `check`（拒绝的响应也查）。`headers` 给了就用它当凭据（不给是测试控制面默认的凭据）。
 * 返回读到 200 的个数（读不到的是路径随便填的、没有权限的）。
 */
export async function sweepReads(
	cp: TestControlPlane,
	ids: SweepIds,
	check: SweepCheck,
	headers?: Record<string, string>,
): Promise<number> {
	const reads = httpContract.filter(
		(def) =>
			def.effect === "read" && def.method === "GET" && !("kind" in def && def.kind === "stream"),
	);
	expect(reads.length).toBeGreaterThan(30);
	const resolved = { ...ids, chain: await chainOf(cp, ids) };
	let read = 0;
	for (const def of reads) {
		const path = fillPath(def.path, resolved);
		const res = await cp.fetch(path, headers ? { headers } : undefined);
		check(`GET ${path}`, await res.text(), res.status);
		if (res.status === 200) read += 1;
	}
	return read;
}

/**
 * 契约里方法不是 GET 的只读接口（NON_GET_READS，例如检查场景文档）各调一遍：请求体由 `bodies` 按「方法 路径模板」给出，表里新登记的
 * 接口在这里没有请求体时直接报错（要补上）。响应交给 `check`。返回 200 的个数。
 */
export async function sweepNonGetReads(
	cp: TestControlPlane,
	ids: SweepIds,
	bodies: Record<string, unknown>,
	check: SweepCheck,
	headers?: Record<string, string>,
): Promise<number> {
	const reads = httpContract.filter((def) => def.effect === "read" && def.method !== "GET");
	expect(reads.map((def) => `${def.method} ${def.path}`).sort()).toEqual(
		Object.keys(NON_GET_READS).sort(),
	);
	let read = 0;
	for (const def of reads) {
		const key = `${def.method} ${def.path}`;
		if (!(key in bodies)) throw new Error(`${key} 没有请求体：在调用 sweepNonGetReads 的地方补上`);
		const path = fillPath(def.path, ids);
		const res = await cp.fetch(path, {
			method: def.method,
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify(bodies[key]),
		});
		check(`${def.method} ${path}`, await res.text(), res.status);
		if (res.status === 200) read += 1;
	}
	return read;
}

/**
 * 连上的流怎么证明读到了内容：`waitFor` 给每条连上的流一个等待标记——**这条流自己的业务内容**（节点写出的、已经打码的文字，
 * 运行视图里打码的参数……），等到它出现才检查。没有出口：标记是空的直接报错（每条流第一条都是控制面时间，
 * 不等内容就等于什么都没查），流里没有内容的，先给它造内容。
 */
export interface StreamContent {
	waitFor: (path: string) => string;
}

/** 契约里的 SSE 接口有几条。 */
export const contractStreams = () =>
	httpContract.filter((def) => def.effect === "read" && "kind" in def && def.kind === "stream");

/**
 * 契约里的每个 SSE 接口各连一次：连上之后收到的消息交给 `check`；没连上（不是 200 的 SSE：路径随便填的、没有权限的）的响应全文
 * 同样交给 `check`，不跳过。连不上（网络错误）照常抛出。返回连上了几个。
 */
export async function sweepStreams(
	cp: TestControlPlane,
	ids: SweepIds,
	check: SweepCheck,
	options: StreamContent & { headers?: Record<string, string> },
): Promise<number> {
	const streams = contractStreams();
	// 下限只是防「按契约遍历」遍历到空：在线编辑者的 SSE 删掉之后契约里还有 4 条（运行的状态、运行和任务的日志、任务的动作）。
	expect(streams.length).toBeGreaterThanOrEqual(4);
	let opened = 0;
	for (const def of streams) {
		const path = fillPath(def.path, ids);
		const result = await SseClient.tryOpen(cp, path, options.headers);
		if (!("stream" in result)) {
			check(`SSE ${path}`, result.text, result.status);
			continue;
		}
		const sse = result.stream;
		opened += 1;
		try {
			// 每条流连上时先发一条控制面时间，运行和任务的流接着发当前状态。
			await eventually(() => expect(sse.received.length).toBeGreaterThan(0));
			// 带内容的事件（日志的行、动作、运行视图）在第一条之后才到：等到这条流自己的业务内容出现才检查。
			const marker = options.waitFor(path);
			if (marker === "") {
				throw new Error(
					`SSE ${path} 连上了，但 waitFor 没有给它等待标记：给这条流一个它自己的业务内容（打码之后的文字），没有就先准备数据`,
				);
			}
			await eventually(() => expect(JSON.stringify(sse.received)).toContain(marker));
			check(`SSE ${path}`, JSON.stringify(sse.received), 200);
		} finally {
			sse.close();
		}
	}
	return opened;
}
