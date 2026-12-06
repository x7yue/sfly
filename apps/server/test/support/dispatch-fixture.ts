import { toBinary } from "@bufbuild/protobuf";
import type { ResolveBudget } from "@sfly/orchestration";
import { ServerMessageSchema } from "@sfly/proto";
import { newTaskToken } from "../../src/agents/task-credentials.js";
import type { DispatchHooks, RoundStats } from "../../src/engine/dispatch-hooks.js";
import type { DispatchLimits } from "../../src/engine/dispatch-limits.js";
import { loadQueuedHead } from "../../src/engine/dispatch-queue.js";
import { ApiClient } from "./api-client.js";
import { REF_P, sinkDocument } from "./assign-size-fixture.js";
import { FakeAgent } from "./fake-agent.js";
import { publishPackage } from "./package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./test-control-plane.js";

export interface Rig {
	cp: TestControlPlane;
	api: ApiClient;
	rounds: RoundStats[];
	pending: number[];
	headCalls: { count: number };
	/** 派发过程中生成任务令牌、精确编码消息的次数（空闲槽位为 0 时都不该发生）。 */
	work: { tokens: number; encodes: number };
	/** 每次解析任务输入之后的预算（成功、失败都有），按发生的先后。 */
	resolved: ResolveBudget[];
	onRound: { current?: (stats: RoundStats) => void };
	onHead: { current?: () => void };
	onMask: { current?: Required<DispatchHooks>["afterMask"] };
	skipFail: { current?: (taskId: string) => boolean };
	close(): Promise<void>;
}

export async function startRig(
	options: {
		limits?: Partial<DispatchLimits>;
		cp?: Parameters<typeof startTestControlPlane>[0];
		log?: string[];
		/** 触发用的解析预算（不给时用默认的）。 */
		triggerBudget?: () => ResolveBudget;
	} = {},
): Promise<Rig> {
	const rounds: RoundStats[] = [];
	const pending: number[] = [];
	const headCalls = { count: 0 };
	const work = { tokens: 0, encodes: 0 };
	const resolved: ResolveBudget[] = [];
	const onRound: Rig["onRound"] = {};
	const onHead: Rig["onHead"] = {};
	const skipFail: Rig["skipFail"] = {};
	const onMask: Rig["onMask"] = {};
	const cp = await startTestControlPlane({
		...options.cp,
		logger: options.cp?.logger,
		dispatchHooks: {
			limits: options.limits,
			loadQueuedHead: (tx, agent, limit) => {
				headCalls.count++;
				onHead.current?.();
				return loadQueuedHead(tx, agent, limit);
			},
			afterRound: (stats) => {
				rounds.push(stats);
				onRound.current?.(stats);
			},
			newTaskToken: () => {
				work.tokens++;
				return newTaskToken();
			},
			encode: (message) => {
				work.encodes++;
				return toBinary(ServerMessageSchema, message);
			},
			afterMask: (tally, inputs) => onMask.current?.(tally, inputs),
			afterResolve: (budget) => resolved.push(budget),
			newTriggerBudget: options.triggerBudget,
			skipFailTask: (task) => skipFail.current?.(task.id) ?? false,
			log: (message) => options.log?.push(message),
			onContinuationScheduled: (_agent, size) => pending.push(size),
		},
	});
	const api = new ApiClient(cp);
	await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
	await publishPackage(cp, "stub", "2.0.0", { echo: ["v"] });
	return {
		cp,
		api,
		rounds,
		pending,
		headCalls,
		work,
		resolved,
		onRound,
		onHead,
		onMask,
		skipFail,
		close: () => cp.close(),
	};
}

export const goodDocument = (agent: string) => ({
	...sinkDocument([REF_P, "${{ params.q }}"]),
	default_agent: agent,
});

/** 派发时因为同一台 Agent 上另一个版本在用而失败的场景（`goodDocument` 的任务在 Agent 上时）。 */
export const badDocument = (agent: string) => ({
	...sinkDocument([REF_P, "${{ params.q }}"]),
	default_agent: agent,
	packages: { stub: "2.0.0" },
});

export const PARAMS = { p: "x", q: "q" };

export async function connectPreparing(rig: Rig, name: string, slots: number): Promise<FakeAgent> {
	return FakeAgent.connect(rig.cp.grpcUrl, { name, slots }, { preparing: true });
}
