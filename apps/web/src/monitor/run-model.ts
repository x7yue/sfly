import {
	ACTIVE_STATUSES,
	type AttemptView,
	type ChainRunView,
	errorHeadline,
	type LogOrigin,
	type NodeRunView,
	type ProgressEvent,
	type RunLogScope,
	type RunView,
	runViewFailures,
	type StoredNode,
	type StoredOrchestrationDocument,
	type TaskProgressView,
} from "@sfly/schema";
import type { RunNodeName } from "#/components/node-name";
import { runStatusView, type StatusKind } from "#/components/status";
import { attemptLabel, chainLabel as chainName, LOG_FILE_PROBLEMS_SHOWN } from "#/lib/copy";
import { formatProgress, shortId } from "#/lib/format";
import { chainNameParts, nodeNameParts, subflowNameParts } from "#/lib/run-names";
import { fixed, joinParts, type TextPart, untrusted } from "#/lib/untrusted-text";
import { type NodeRef, nodeKey, sameNode } from "./node-ref";

/** 运行监控页对运行视图的整理：状态显示、链实例的层级顺序、节点标题与取消的影响。 */

/** 运行的状态；取消后等待清理的运行显示为「取消中」，不是「运行中」。 */
export const runStatus = (run: Pick<RunView, "status" | "cancel">) =>
	runStatusView(run.status, { cancelling: run.cancel !== null, forced: !!run.cancel?.forced_at });

/** 链实例的状态；运行取消后还没结束的链同样显示为「取消中」。 */
export const chainRunStatus = (chain: ChainRunView, cancelling: boolean) =>
	runStatusView(chain.status, { cancelling });

/** 链实例按层级排列：主链在前，每个子流程实例紧跟在派发它的链后面（同级按开始时间）。 */
export function orderedChains(run: RunView): ChainRunView[] {
	const children = new Map<string | null, ChainRunView[]>();
	for (const chain of run.chains) {
		const parent = chain.parent_chain_instance_id;
		children.set(parent, [...(children.get(parent) ?? []), chain]);
	}
	const out: ChainRunView[] = [];
	const visit = (parent: string | null) => {
		const list = [...(children.get(parent) ?? [])].sort(
			(a, b) => Date.parse(a.started_at) - Date.parse(b.started_at),
		);
		for (const chain of list) {
			out.push(chain);
			visit(chain.id);
		}
	};
	visit(null);
	// 父链不在视图里的实例（不应出现）放在最后，不丢。
	for (const chain of run.chains) if (!out.includes(chain)) out.push(chain);
	return out;
}

/** 链实例的名称：主链，或「子流程 <名称> · <实例短 ID>」。 */
export const chainLabel = (chain: ChainRunView) =>
	chainName({ chain_id: chain.chain_id, subflow: chain.depth > 0, name: chain.name }, chain.id);

/** 链实例的名称写成一句话的各段（{@link chainLabel} 的分段写法）：子流程名称是成员写的一段。 */
export const chainParts = (chain: ChainRunView): TextPart[] =>
	chainNameParts(
		{ chain_id: chain.chain_id, subflow: chain.depth > 0, name: chain.name },
		chain.id,
	);

/** 链实例名称的两段：名称（分段，子流程名称是成员写的）与实例短 ID（等宽字体）；主链没有短 ID。拼起来是 {@link chainLabel}。 */
export function chainLabelParts(chain: ChainRunView): { name: TextPart[]; id: string | null } {
	const subflow = chain.depth > 0;
	return {
		name: chainNameParts({ chain_id: chain.chain_id, subflow, name: chain.name }),
		id: subflow ? shortId(chain.id) : null,
	};
}

/** 节点 ID → 文档里的节点（标题、always 标记、引用了哪些参数）。 */
export const documentNodes = (doc: StoredOrchestrationDocument | undefined) =>
	new Map((doc?.nodes ?? []).map((n) => [n.id, n]));

/**
 * 停止子流程节点要停止的子流程（子流程入口的节点 ID）：取自运行绑定的版本里这个节点的配置（运行时记在任务输入里的就是它），
 * 不读运行视图里的输入（输入大了会被省略，#633）；不是停止子流程节点、还没有选择子流程时为 undefined。
 */
export function stopSubflowTarget(
	doc: StoredOrchestrationDocument | undefined,
	nodeId: string,
): string | undefined {
	const node = documentNodes(doc).get(nodeId);
	return node?.kind === "stop_subflow" ? node.subflow : undefined;
}

/** 停止子流程节点停止的子流程（按子流程入口 ID）在运行里的名称（每次运行每个子流程最多一个实例）。 */
export function stoppedSubflowLabel(run: RunView, subflowId: string): TextPart[] {
	const chain = run.chains.find((c) => c.chain_id === subflowId);
	return chainNameParts({ chain_id: subflowId, subflow: true, name: chain?.name ?? null });
}

/**
 * 合并视图的日志面板上，日志文件有问题的任务的说明（#721）：最多列 {@link LOG_FILE_PROBLEMS_SHOWN} 个（控制面给的更多，写「等共 N 个」），
 * 每个写明是不在了还是比记录的短；没有问题时为 null。节点名、子流程名是成员写的，各自是一段（#714）。
 */
export function logFileProblemsNote(
	run: RunView,
	problems: readonly (LogOrigin & { problem: "missing" | "short" })[],
	total: number,
): TextPart[] | null {
	if (problems.length === 0) return null;
	const all = Math.max(total, problems.length);
	const shown = problems.slice(0, LOG_FILE_PROBLEMS_SHOWN);
	const items = joinParts(
		shown.map((p) => [
			...logOrigin(run, p),
			p.problem === "missing" ? fixed`（不在了）` : fixed`（比记录的短）`,
		]),
		fixed`、`,
	);
	return [
		untrusted(String(all)),
		fixed` 个任务的日志文件有问题：`,
		...items,
		...(all > shown.length ? [fixed`，等共 `, untrusted(String(all)), fixed` 个`] : []),
		fixed`。这些任务这里只有剩下的日志，下载整个运行的日志也会失败；可能被删除、截短、主机掉电，或数据库和数据目录分开恢复，要找回只能从备份恢复数据目录。`,
	];
}

export const isAlways = (decl: StoredNode | undefined) =>
	!!decl && "always" in decl && decl.always === true;

export function findNode(run: RunView, ref: NodeRef | null): NodeRunView | undefined {
	if (!ref) return undefined;
	return run.chains
		.find((c) => c.id === ref.chainInstanceId)
		?.nodes.find((n) => n.node_id === ref.nodeId);
}

/**
 * 合并日志里一行的来源节点（#220）：「子流程名 / 显示名称（节点 ID） #尝试序号」。主链省略子流程名；
 * 显示名称取自运行视图（日志行只带节点 ID）；节点只有一次尝试时省略尝试序号（运行视图里还没有新的尝试时，
 * 按这一行自己的序号判断）。
 */
export function logOrigin(run: RunView, origin: LogOrigin): TextPart[] {
	const node = findNode(run, { chainInstanceId: origin.chain_instance_id, nodeId: origin.node_id });
	const retried = origin.attempt > 1 || (node?.attempts.length ?? 0) > 1;
	return [
		...(origin.subflow === null ? [] : [...subflowNameParts(origin.subflow), fixed` / `]),
		...nodeNameParts(node ?? { node_id: origin.node_id }),
		...(retried ? [fixed` #`, untrusted(String(origin.attempt))] : []),
	];
}

/**
 * 日志页签合并视图的节点范围（#224）：节点筛选里勾选的、运行里有的节点，没有筛选时是全部节点（undefined）。
 * 平台自带图表的键和还不在运行里的键不是节点；清空筛选是没有任何节点（空范围），不是全部节点。
 */
export function logScope(
	run: RunView,
	filter: ReadonlySet<string> | null,
): RunLogScope | undefined {
	if (!filter) return undefined;
	return run.chains.flatMap((chain) =>
		chain.nodes
			.filter((node) => filter.has(nodeKey({ chainInstanceId: chain.id, nodeId: node.node_id })))
			.map((node) => ({ chain_instance_id: chain.id, node_id: node.node_id })),
	);
}

const nodeRefs = (run: RunView) =>
	orderedChains(run).flatMap((c) =>
		c.nodes.map((n) => ({ chainInstanceId: c.id, nodeId: n.node_id, status: n.status })),
	);

const toRef = (pick: { chainInstanceId: string; nodeId: string } | undefined): NodeRef | null =>
	pick ? { chainInstanceId: pick.chainInstanceId, nodeId: pick.nodeId } : null;

/**
 * 监控页打开运行时默认选中的节点：链接里给的节点，其次第一个失败的节点（{@link runFailures}）；都没有时不选，
 * 底部面板显示全部节点合并后的日志。执行中的节点不默认选中：会把日志范围收窄到一个可能还没输出的节点，
 * 而别的节点正在写日志。节点 ID 在一次运行里只对应一个链实例（一个子流程最多一个实例，docs/SEMANTICS.md §1.2），
 * 所以链接里给节点 ID 就能定位到它所在的实例。
 */
export function initialSelection(run: RunView, linkedNode?: string): NodeRef | null {
	const linked = linkedNode ? nodeRefs(run).find((n) => n.nodeId === linkedNode) : undefined;
	return toRef(linked ?? runFailures(run)[0]);
}

/**
 * 运行里最终失败的节点，按失败的先后（@sfly/schema 的 `runViewFailures`，链实例按运行视图的顺序）：第一项是
 * 「第一个失败的节点」，控制台、运行记录、运行通知用同一份顺序。
 */
function runFailures(run: RunView) {
	return runViewFailures(run.chains).map(({ chain, node }) => ({
		chain,
		node,
		chainInstanceId: chain.id,
		nodeId: node.node_id,
	}));
}

/** 运行抽屉的摘要要看最近日志的节点：{@link initialSelection} 选中的节点，其次是还在进行的节点（运行抽屉没有「不选」）。 */
export function focusNode(run: RunView, nodeId?: string): NodeRef | null {
	return (
		initialSelection(run, nodeId) ??
		toRef(nodeRefs(run).find((n) => (ACTIVE_STATUSES as readonly string[]).includes(n.status)))
	);
}

/**
 * 节点最新一次尝试的进度（ctx.progress），如 `308/3000`；没有进度为 null。
 * 进度只跟着尝试走，节点结束后仍保留最后一次上报的值。
 */
export function progressLabel(node: NodeRunView): string | null {
	const progress = node.attempts.at(-1)?.progress;
	if (!progress) return null;
	return formatProgress(progress.current, progress.total);
}

/** 一个最终失败的节点：它的第几次尝试、失败原因的一行和错误信息的全文。 */
export interface RunFailure {
	ref: NodeRef;
	node: RunNodeName;
	/** 失败的那次尝试的序号；节点没有尝试记录时为 null。 */
	attempt: number | null;
	/** 失败原因的一行（`errorHeadline`，不含堆栈）；没有错误信息时为空字符串。 */
	message: string;
	/** 错误信息的全文（含堆栈）；没有错误信息时为空字符串。 */
	detail: string;
	/** 节点代码里出错的位置（「模块.函数 第 N 行」，`error.location`）；没有时为 null。 */
	location: string | null;
	/** 失败的那次尝试结束的时间（控制面时间）；没有时为 null。 */
	endedAt: string | null;
	/** 节点所在的子流程实例（「子流程 压测监控 · 5e2d」，子流程名称是成员写的一段）；主链上的节点为 null。 */
	chain: TextPart[] | null;
}

function failureOf({ chain, node }: { chain: ChainRunView; node: NodeRunView }): RunFailure {
	const attempt = [...node.attempts].reverse().find((a) => a.error) ?? node.attempts.at(-1);
	const error = node.error ?? attempt?.error ?? null;
	return {
		ref: { chainInstanceId: chain.id, nodeId: node.node_id },
		node: { node_id: node.node_id, display_name: node.display_name },
		attempt: attempt?.attempt ?? null,
		message: errorHeadline(error?.message),
		detail: error?.message.trim() ?? "",
		location: error?.location ?? null,
		endedAt: attempt?.ended_at ?? null,
		chain: chain.depth > 0 ? chainParts(chain) : null,
	};
}

/** 第一个失败的节点；没有失败的节点时为 null（运行中也可能已有失败的节点）。 */
export function runFailure(run: RunView): RunFailure | null {
	const [first] = runFailures(run);
	return first ? failureOf(first) : null;
}

/** 所有最终失败的节点，按失败的先后；第一项是 {@link runFailure}。 */
export const allRunFailures = (run: RunView): RunFailure[] => runFailures(run).map(failureOf);

/**
 * 下一个失败的节点（F）：失败的节点按失败的先后（与 {@link runFailure} 一致）排成一圈，选中的是其中一个时
 * 取它后面的一个，到末尾回到第一个；选中的不是失败节点（或没有选中）时从第一个开始。没有失败的节点为 null。
 */
export function nextFailure(run: RunView, selected: NodeRef | null): NodeRef | null {
	const failed = runFailures(run);
	const at = failed.findIndex((n) => sameNode(n, selected));
	return toRef(failed[at + 1] ?? failed[0]);
}

/** 失败的那次尝试：「（第 2 次尝试）」；节点没有尝试记录时为空。 */
export const failureAttempt = (failure: RunFailure): string =>
	failure.attempt === null ? "" : `（${attemptLabel(failure.attempt)}）`;

/** 错误信息前的分隔：紧跟全角括号时不再加空格。 */
export const failureMessageSeparator = (failure: RunFailure): string =>
	failure.attempt === null ? " · " : "· ";

/**
 * 失败摘要：「失败于 核对结果（verify）（第 2 次尝试）· AssertionError: 仍然漏拦」。
 * 监控页顶栏（悬停提示）与运行结束的通知共用这一份文字。节点名（成员写的）、错误信息（节点写的）各自是一段。
 */
export function failureSummary(failure: RunFailure): TextPart[] {
	return [
		fixed`失败于 `,
		...nodeNameParts(failure.node),
		...(failure.attempt === null
			? []
			: [fixed`（第 `, untrusted(String(failure.attempt)), fixed` 次尝试）`]),
		...(failure.message
			? [failure.attempt === null ? fixed` · ` : fixed`· `, untrusted(failure.message)]
			: []),
	];
}

/** 浏览器标签页标题前的状态符号（标题只能是文字）。 */
const TITLE_MARK: Partial<Record<StatusKind, string>> = {
	running: "●",
	ok: "✓",
	failed: "✕",
	cancelled: "○",
};

/** 运行监控页的浏览器标签页标题：「● 运行中 · 日终数据处理 · sfly」。 */
export function runDocumentTitle(run: Pick<RunView, "status" | "cancel">, name: string): string {
	const status = runStatus(run);
	const mark = TITLE_MARK[status.kind];
	return `${mark ? `${mark} ` : ""}${status.label} · ${name} · sfly`;
}

/** 取消整个运行的影响（docs/SEMANTICS.md §3.4），在取消确认弹窗里列出。 */
export function cancelImpact(run: RunView, doc: StoredOrchestrationDocument | undefined) {
	const decls = documentNodes(doc);
	const nodes = run.chains.flatMap((c) => c.nodes);
	const notStarted = (n: NodeRunView) => n.status === "pending" || n.status === "queued";
	return {
		/** 正在执行（或准备中、等待中）的节点：先优雅终止。 */
		running: nodes.filter((n) => ["running", "dispatched", "waiting"].includes(n.status)),
		/** 还没开始的 always 节点：照常执行清理。 */
		always: nodes.filter((n) => notStarted(n) && isAlways(decls.get(n.node_id))),
		/** 还没开始的普通节点：标记为已取消。 */
		cancelled: nodes.filter((n) => notStarted(n) && !isAlways(decls.get(n.node_id))),
	};
}

/** 入口参数和子流程入口参数中标记为 secret 的参数名。 */
export function secretParams(doc: StoredOrchestrationDocument | undefined): Set<string> {
	return new Set(
		(doc?.nodes ?? [])
			.flatMap((n) =>
				n.kind === "entry" || n.kind === "subflow_entry" ? n.params.filter((p) => p.secret) : [],
			)
			.map((p) => p.name),
	);
}

/**
 * 输入里引用了 secret 参数的键：控制面已把 secret 的值替换成掩码，这里再把整个值打码
 * （值可能是由 secret 参数拼出来的）。
 */
export function secretInputKeys(
	decl: StoredNode | undefined,
	secrets: ReadonlySet<string>,
): Set<string> {
	if (secrets.size === 0 || !decl) return new Set();
	const values = decl.kind === "package" ? decl.inputs : decl.kind === "async" ? decl.params : {};
	return new Set(
		Object.entries(values)
			.filter(([, v]) =>
				[...secrets].some((s) => new RegExp(`params\\.${s}\\b`).test(JSON.stringify(v))),
			)
			.map(([k]) => k),
	);
}

export const MASK = "••••••";

/**
 * 缓存里已有的运行视图和新到的视图之间该保留哪一份（#47）。运行视图有多个来源——事件流推送、
 * 取消与触发的响应、重新获取——到达顺序不一定是生成顺序：运行结束前生成、结束后才到达的响应会把最终状态
 * 改回「运行中」，而运行已经结束，事件流不会再推送，界面就停在旧状态。运行结束后不会再回到运行中，
 * 所以已结束的视图不被「运行中」的视图覆盖。运行中的视图之间整份谁新谁旧无法判断，但节点的状态只往前走，
 * 见 {@link keepAdvancedNodes}；进度见 {@link keepNewerProgress}；运行通知的投递状态也不会回退，
 * 见 {@link keepSettledNotification}。
 */
export function latestRunView(current: RunView | undefined, next: RunView): RunView {
	// 只在同一个运行的视图之间取舍：不同的运行可能用着一样的链实例 ID 和节点 ID，旧运行的状态不能带进新运行。
	if (current === undefined || current.id !== next.id) return next;
	if (current.status !== "running" && next.status === "running") return current;
	return keepSettledNotification(
		current,
		keepNewerProgress(current, keepAdvancedNodes(current, next)),
	);
}

/** 节点状态的先后：一次尝试只会 queued → dispatched → running →（waiting →）结束，不会倒回去（重新排队是新的一次尝试）。 */
const NODE_STAGE: Record<NodeRunView["status"], number> = {
	pending: 0,
	queued: 1,
	dispatched: 2,
	running: 3,
	waiting: 4,
	success: 5,
	failed: 5,
	skipped: 5,
	cancelled: 5,
	stopped: 5,
};

/** 结束了的状态（{@link NODE_STAGE} 里最后一档）。 */
const ENDED = NODE_STAGE.success;

/**
 * 缓存里的节点 `a` 要保留、不被新视图里的 `b` 换掉：`a` 的尝试更多（重试、新的一次尝试从 queued 重新开始），或者同样多的尝试、
 * 最近一次的状态更靠后；同一次尝试已经结束了的，也不被另一个结束的状态换掉（结束了的状态不会再变：两份说法不同时保留已经显示的那份，不来回跳）。
 */
const nodeAhead = (a: NodeRunView, b: NodeRunView) => {
	if (a.attempts.length !== b.attempts.length) return a.attempts.length > b.attempts.length;
	const [stageA, stageB] = [NODE_STAGE[a.status], NODE_STAGE[b.status]];
	return stageA > stageB || (stageA === ENDED && stageB === ENDED && a.status !== b.status);
};

/**
 * 运行中的视图之间，同一个节点的状态只往前走（#832）。抽屉打开时的 `GET /runs/:id` 在 TaskStarted 之前读库（节点还是
 * 「准备中」），响应却晚于事件流连上时推来的视图（已经「执行中」）到达：整份换成后到的，节点就倒回了「准备中」，
 * 之后要等下一次变化才推送，没有变化就一直停在那里（运行抽屉、运行监控都会这样）。所以缓存里的节点比新视图里的走得更远时，
 * 这个节点保留缓存里的那一份，视图的其余部分用新到的。节点更多的尝试（重试）、尝试结束（包括取消）都算走得更远。
 */
function keepAdvancedNodes(current: RunView, next: RunView): RunView {
	const known = new Map<string, NodeRunView>();
	for (const chain of current.chains)
		for (const node of chain.nodes) known.set(`${chain.id}\n${node.node_id}`, node);
	const ahead = (chainId: string, node: NodeRunView) => {
		const kept = known.get(`${chainId}\n${node.node_id}`);
		return kept && nodeAhead(kept, node) ? kept : undefined;
	};
	if (!next.chains.some((c) => c.nodes.some((n) => ahead(c.id, n)))) return next;
	return {
		...next,
		chains: next.chains.map((chain) => ({
			...chain,
			nodes: chain.nodes.map((node) => ahead(chain.id, node) ?? node),
		})),
	};
}

/**
 * 运行通知的投递状态只会从排队中变成有结果（已送达、投递失败、已丢弃），不会回到排队中（#258）。运行结束时
 * 事件流推送的视图和重新获取的响应都带着「排队中」，而结果只在投递之后的视图里：投递之前生成、之后才到达的
 * 响应（慢的重新获取）会把缓存里已有的结果改回排队中，要等下一次定时重新获取才纠正。所以缓存里已有结果、
 * 新视图仍是排队中时保留缓存里的通知状态，视图的其余部分用新到的。
 */
function keepSettledNotification(current: RunView, next: RunView): RunView {
	const settled = current.run_notification;
	if (
		settled === null ||
		settled.status === "queued" ||
		next.run_notification?.status !== "queued"
	) {
		return next;
	}
	return { ...next, run_notification: settled };
}

/**
 * 进度不在运行视图的推送条件里：只走 progress 事件，不触发新的 run 推送。所以进度推送之前查询、之后才到达的
 * 运行视图（例如事件流连上时那一次推送、重新获取的响应）会把刚推来的进度改回旧值，而之后不一定还有推送来纠正，
 * 界面就停在旧进度上（#110）。进度只会更新、不会清空，所以按尝试保留时间更新的那一份。
 */
function keepNewerProgress(current: RunView, next: RunView): RunView {
	const known = new Map<string, TaskProgressView>();
	for (const chain of current.chains)
		for (const node of chain.nodes)
			for (const a of node.attempts) if (a.progress) known.set(a.task_id, a.progress);
	const newer = (a: AttemptView) => {
		const kept = known.get(a.task_id);
		return kept && (!a.progress || progressOrder(kept) > progressOrder(a.progress))
			? kept
			: undefined;
	};
	if (!next.chains.some((c) => c.nodes.some((n) => n.attempts.some(newer)))) return next;
	return {
		...next,
		chains: next.chains.map((chain) => ({
			...chain,
			nodes: chain.nodes.map((node) => ({
				...node,
				attempts: node.attempts.map((a) => {
					const progress = newer(a);
					return progress ? { ...a, progress } : a;
				}),
			})),
		})),
	};
}

/**
 * 进度的先后：按控制面时间比（ADR 0018，Agent 时间可能倒退）；升级之前保存的进度没有控制面时间，退回 Agent 时间。
 */
const progressOrder = (p: TaskProgressView) => Date.parse(p.time ?? p.agent_time ?? "") || 0;

/** 把一条进度推送合并进运行视图（只改对应尝试的 progress）。 */
export function applyProgress(run: RunView | undefined, event: ProgressEvent): RunView | undefined {
	if (!run) return run;
	return {
		...run,
		chains: run.chains.map((chain) =>
			chain.id !== event.chain_instance_id
				? chain
				: {
						...chain,
						nodes: chain.nodes.map((node) =>
							node.node_id !== event.node_id
								? node
								: {
										...node,
										attempts: node.attempts.map((a) =>
											a.task_id === event.task_id ? { ...a, progress: event.progress } : a,
										),
									},
						),
					},
		),
	};
}
