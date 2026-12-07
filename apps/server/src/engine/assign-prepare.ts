import { isDeepStrictEqual } from "node:util";
import { create, toBinary } from "@bufbuild/protobuf";
import { nodeAgentNotRegistered, nodeNameWithId, referencesRunState } from "@sfly/orchestration";
import { type ServerMessage, ServerMessageSchema } from "@sfly/proto";
import { type DiagnosticBudget, lockedVersion, type RunState } from "@sfly/schema";
import type { AgentConnection } from "../agents/agent-hub.js";
import { insertTaskCredential, newTaskToken } from "../agents/task-credentials.js";
import type { Tx } from "../db/database.js";
import { isBusy } from "../db/engine-waits.js";
import { isDatabaseError } from "../db/errors.js";
import { MaskWorkExceeded } from "../logs/secrets.js";
import { workbenchOf } from "../projects/project-workbench.js";
import { RunStateError, runStateForDispatch, type SelfNode } from "../runs/run-state-source.js";
import { withheldNote } from "../runs/withheld-secrets.js";
import { allowsSecretsOnWorkbench, workbenchDispatchProblem } from "../runs/workbench-secrets.js";
import type { AssignContent, AssignContentOf } from "./assign-content.js";
import { assignTooLargeMessage } from "./assign-size.js";
import type { ChainPlan, PackageNode } from "./chain.js";
import type { DispatchHooks } from "./dispatch-hooks.js";
import type { DispatchLimits } from "./dispatch-limits.js";
import { quotaOf, recordTaskInputs, runInputQuotaMessage } from "./run-input-quota.js";
import type { ChainDriver, ChainRow, RunRow, Step, TaskRow } from "./step.js";
import {
	otherVersionsInUse,
	recordVersionConflicts,
	versionInUseMessage,
} from "./version-conflict.js";
import type { WriteMasking } from "./write-masking.js";

/**
 * 错误最里层原因的说明。查询出错时外层（drizzle）的说明带着整条 SQL 和参数（可能是 1 MB 的输出），
 * 最里层才是数据库给的原因。
 */
function rootMessage(error: unknown): string {
	let cause = error;
	while (cause instanceof Error && cause.cause !== undefined) cause = cause.cause;
	return cause instanceof Error ? cause.message : String(cause);
}

/** 一批任务的工作量，边处理边累计（dispatch-queue.ts 按它决定这一批什么时候结束）。 */
export interface RoundMeter {
	/** 失败说明的诊断扫描共用的额度。 */
	readonly budget: DiagnosticBudget;
	/** 整条派发消息大小的累计记账值（UTF-8 字节）。 */
	accountedBytes: number;
	/** 派发前的检查（逐字段数消息大小）实际数过的 UTF-8 字节数之和。 */
	l1Units: number;
	/** 输入序列化之前的有界扫描的工作量之和（读过的码元数加访问的值个数）。 */
	inputsScanWork: number;
	/** `JSON.stringify` 实际生成的字符数之和。 */
	stringifyChars: number;
	/** 构造派发消息对象（含生成任务令牌）的工作量：消息的字节数之和。 */
	buildBytes: number;
	/** 提交前精确编码输出的字节数之和。 */
	l2Bytes: number;
	/** 输入打码处理访问的值和字符数之和。 */
	maskUnits: number;
	/** 「Agent」类型输入的引用项累计。 */
	referenceItems: number;
}

export interface PrepareDeps {
	chain: ChainDriver;
	assignContent: AssignContentOf;
	masking: WriteMasking;
	runLink: (project: string, runId: string) => string;
	leaseFrom: (now: Date) => Date;
	limits: DispatchLimits;
	hooks: DispatchHooks;
	/** 提交前的精确大小和派发前的检查数的不一致（只当缺陷处理）：写一行日志，只写字节数。 */
	onSizeMismatch: (event: { counted: number; encoded: number }) => void;
}

/**
 * 把任务标记为 dispatched（派发即设租约）并返回要发给 Agent 的派发消息。派发什么由派发内容回答
 * （assign-content.ts）；它说不能派发、或者准备它的过程中出错时，任务以 config_error 或 env_error 失败（不重试），
 * 返回 undefined：一个任务准备不好不能卡住这台 Agent 上排在它后面的任务（见 {@link assignContentOf}）。
 *
 * 顺序：派发内容（含派发前的大小检查）→ 生成任务令牌（只在内存）→ 用这个令牌编码整条消息、按真实字节数检查 →
 * 打码记录和输入落库 → `dispatched` 和令牌入库（同一个事务）。令牌在检查通过之后才入库，检查没过的尝试库里没有它的任何一行、
 * 也没有输入。
 */
export async function prepareAssign(
	deps: PrepareDeps,
	step: Step,
	conn: AgentConnection,
	task: TaskRow,
	meter: RoundMeter,
): Promise<ServerMessage | undefined> {
	const { chain } = deps;
	const fail = async (kind: Parameters<ChainDriver["failTask"]>[2], message: string) => {
		if (deps.hooks.skipFailTask?.(task)) return;
		await chain.failTask(step, task, kind, message);
	};
	const quota = quotaOf(deps.limits, deps.hooks);
	const located = await chain.locate(step.tx, task);
	const { run, chain: chainRow, plan, index, node } = located;
	if (node.kind !== "package") throw new Error(`task ${task.id} is not a package node`);
	// 任务只派发给连接在这次运行所在的项目里的 Agent：别的项目的 Agent 和没有注册过一样，任务按配置错误失败
	// （不重试），说明和入队时、预检时的一样。入队时已经核对过；这里是升级前已经入队的，和入队之后 Agent
	// 才换了项目的。Agent 的项目从凭据得出（#492），所以**以连接的项目为准**，不是库里登记记录的项目：
	// 连接的项目和登记一致由 `AgentHub.attach` 在锁里保证，这里是派发前的最后一道核对。
	if (conn.project !== run.projectId) {
		await fail("config_error", nodeAgentNotRegistered(nodeNameWithId(node), conn.name));
		return undefined;
	}
	const document = await chain.document(step.tx, run.orchestrationVersionId);
	const packageVersion = lockedVersion(document.packages, node.package) ?? "";
	// 这台 Agent 上同一个节点包的另一个版本正在执行：装上这个版本会换掉它的代码（#449）。预检拦过，这里是预检之后
	// 别的运行先派发到这台 Agent 上的。任务以 env_error 失败、不重试，不发给 Agent。
	const inUse = await otherVersionsInUse(step.tx, conn.ref, node.package, packageVersion);
	if (inUse.length > 0) {
		const message = versionInUseMessage(node, packageVersion, conn.name, inUse, {
			now: step.now,
			runLink: deps.runLink,
		});
		await recordVersionConflicts(step.tx, [
			{
				at: step.now,
				stage: "dispatch",
				projectId: run.projectId,
				agentName: conn.name,
				package: node.package,
				version: packageVersion,
				message,
			},
		]);
		await fail("env_error", message);
		return undefined;
	}
	const content = await assignContentOf(
		deps,
		step,
		conn,
		task,
		{
			run,
			chain: chainRow,
			plan,
			index,
			node,
			packageVersion,
		},
		meter.budget,
	);
	if (content.wire) meter.l1Units += content.wire.scannedUnits;
	if (content.inputsScanWork !== undefined) meter.inputsScanWork += content.inputsScanWork;
	if (content.ok) meter.stringifyChars += content.stringifyChars;
	if (content.refItems !== undefined) meter.referenceItems += content.refItems;
	if (content.wire) meter.accountedBytes += content.wire.bytes;
	if (!content.ok && content.inputsBytes !== undefined) meter.accountedBytes += content.inputsBytes;
	const tooMuch = () =>
		fail(
			"config_error",
			`节点 ${nodeNameWithId(node)} 的输入太大，没有派发。\n把大的数据存成产物（ctx.artifacts.save），输入里传产物引用；或者把节点拆开，每个只接需要的输出。`,
		);
	if (!content.ok) {
		let message = content.message;
		if (content.inputs) {
			const masked = await maskInputs(deps, step, run, content.inputs, meter);
			if (masked === undefined) {
				await tooMuch();
				return undefined;
			}
			if (!(await recordTaskInputs(step, run, task.id, masked, quota))) {
				await fail("config_error", quotaProblem(node, quota.limitBytes));
				return undefined;
			}
			if (run.secretsWithheld) {
				const work = { units: 0 };
				message += withheldNote(
					node.inputs,
					content.inputs,
					chainRow.params,
					plan.entry.params,
					work,
				);
				meter.accountedBytes += work.units;
			}
		}
		await fail(content.kind, message);
		return undefined;
	}

	// 任务凭据：先生成、检查通过之后才入库（和「派发中」的状态在同一个事务里）。
	const taskToken = (deps.hooks.newTaskToken ?? newTaskToken)();
	const message = create(ServerMessageSchema, {
		body: { case: "assign", value: { ...content.assign, taskToken } },
	});
	meter.buildBytes += content.wire.bytes;
	// 提交前按真实编码结果判定整条消息有没有超过 Agent 一次能收的大小：超过的不落库、不入库令牌。
	let encoded: number;
	try {
		encoded = (deps.hooks.encode ?? ((m) => toBinary(ServerMessageSchema, m)))(message).byteLength;
	} catch (error) {
		const name = error instanceof Error ? error.name : "Error";
		await fail("config_error", `派发消息编码失败（错误类型 ${name}）`);
		return undefined;
	}
	meter.l2Bytes += encoded;
	if (encoded !== content.wire.bytes) {
		meter.accountedBytes += Math.max(0, encoded - content.wire.bytes);
		deps.onSizeMismatch({ counted: content.wire.bytes, encoded });
	}
	if (encoded > deps.limits.messageBytes) {
		const { message: problem } = assignTooLargeMessage({
			subject: `节点 ${nodeNameWithId(node)}`,
			inputs: content.inputs,
			budget: meter.budget,
			lowerBound: encoded,
			exact: true,
			limit: deps.limits.messageBytes,
		});
		await fail("config_error", problem);
		return undefined;
	}

	const inputs = await maskInputs(deps, step, run, content.inputs, meter);
	if (inputs === undefined) {
		await tooMuch();
		return undefined;
	}
	// 带 secret 值的任务不派到工作台（#497）：输入打码前后不一样就是带着原值（secret 参数、经子流程参数传进来的、上游的原样输出）。
	const onWorkbench =
		!allowsSecretsOnWorkbench(run) &&
		!isDeepStrictEqual(inputs, content.inputs) &&
		conn.name === (await workbenchOf(step.tx, run.projectId));
	// 派发阶段（下载、安装、启动）：Agent 上报 TaskStarted 后才记为 running。不派到工作台的，只记输入、任务失败。
	const recorded = await recordTaskInputs(
		step,
		run,
		task.id,
		inputs,
		quota,
		onWorkbench
			? {}
			: {
					status: "dispatched",
					referencedFeishuBots: content.referencedFeishuBots,
					leaseExpiresAt: deps.leaseFrom(step.now),
				},
	);
	if (!recorded) {
		await fail("config_error", quotaProblem(node, quota.limitBytes));
		return undefined;
	}
	if (onWorkbench) {
		await fail("config_error", workbenchDispatchProblem(nodeNameWithId(node), conn.name));
		return undefined;
	}
	step.touchedRuns.add(run.id);
	await insertTaskCredential(
		step.tx,
		{ id: task.id, projectId: run.projectId },
		taskToken,
		conn.credentialId,
		step.now,
	);
	return message;
}

const quotaProblem = (node: PackageNode, limitBytes: number): string =>
	runInputQuotaMessage({ node: nodeNameWithId(node), limitBytes });

/** 写入时打码任务输入，工作量记在 `meter` 上；超过一项的上限时返回 undefined。 */
async function maskInputs(
	deps: PrepareDeps,
	step: Step,
	run: RunRow,
	inputs: Record<string, unknown>,
	meter: RoundMeter,
): Promise<Record<string, unknown> | undefined> {
	const tally = { units: 0, limit: deps.limits.maskUnits };
	try {
		const masked = await deps.masking.record(step, run, inputs, tally);
		deps.hooks.afterMask?.(tally, inputs);
		if (tally.units > tally.limit) throw new MaskWorkExceeded();
		return masked;
	} catch (error) {
		if (error instanceof MaskWorkExceeded) return undefined;
		throw error;
	} finally {
		meter.maskUnits += tally.units;
	}
}

/**
 * 回答这个任务的派发内容：本链的作用域、`${{ run.state }}`（ADR 0031：只在这个节点的输入里引用它时才读运行状态，
 * 读取和把这次尝试记为「准备中」在同一个事务里，没有引用它的节点的派发没有多出任何查询）、派发内容（assign-content.ts）。
 *
 * 准备这个任务的内容时出错，不能让整个派发的事务回滚：回滚之后这台 Agent 上排在它后面的任务全部派发不出去，
 * 每次扫描又从它开始重来。所以出错就让这个任务以 config_error 失败（不重试），错误信息写明原因，同一个事务里别的任务照常派发：
 * - 读运行状态：在保存点里读，数据库报错也只回滚到这里（事务不会中止），转成 {@link RunStateError}（繁忙类错误原样传出）；
 * - 其余的 JS 错误（解析、序列化、元信息不合法……）：按「准备派发内容时出错：原因」失败；
 * - 没有保存点保护时数据库报错（事务已经中止，再写什么都会失败）原样抛出，不是这个任务的问题，和以前一样。
 */
async function assignContentOf(
	deps: PrepareDeps,
	step: Step,
	conn: AgentConnection,
	task: TaskRow,
	at: {
		run: RunRow;
		chain: ChainRow;
		plan: ChainPlan;
		index: number;
		node: PackageNode;
		packageVersion: string;
	},
	diagnostics: DiagnosticBudget,
): Promise<AssignContent> {
	try {
		const scope = await deps.chain.scope(step, at.run, at.chain, at.plan, at.index, at.node.inputs);
		if (referencesRunState(at.node.inputs)) {
			scope.runState = await runStateOf(step.tx, at.run.id, {
				chain_instance_id: at.chain.id,
				node_id: at.node.id,
			});
		}
		return await deps.assignContent(step.tx, {
			task,
			project: at.run.projectId,
			node: at.node,
			packageVersion: at.packageVersion,
			scope,
			target: conn,
			grantedAgents: at.run.grantedAgents,
			diagnostics,
		});
	} catch (error) {
		if (error instanceof RunStateError) {
			return { ok: false, kind: "config_error", message: error.message };
		}
		if (isDatabaseError(error) || isBusy(error)) throw error;
		return {
			ok: false,
			kind: "config_error",
			message: `准备派发内容时出错：${rootMessage(error)}`,
		};
	}
}

/** 读这次运行此刻的状态：在保存点里读，出错时只回滚到保存点，转成 {@link RunStateError}；繁忙类错误原样传出。 */
async function runStateOf(tx: Tx, runId: string, self: SelfNode): Promise<RunState> {
	try {
		return await tx.transaction((savepoint) => runStateForDispatch(savepoint, runId, self));
	} catch (error) {
		if (error instanceof RunStateError || isBusy(error)) throw error;
		throw new RunStateError(
			`解析 \${{ run.state }} 失败：读取这次运行的状态时出错：${rootMessage(error)}`,
		);
	}
}
