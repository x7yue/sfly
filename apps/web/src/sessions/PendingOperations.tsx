import {
	APPROVABLE_KIND_LABELS,
	type OperationSummary,
	type PendingOperationView,
	pendingOperationsApi,
} from "@sfly/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import { Fragment, useEffect, useId, useMemo, useState } from "react";
import { ErrorMessage } from "#/components/feedback/error-message";
import { StatusPill } from "#/components/status";
import { UntrustedText } from "#/components/untrusted-text";
import { ApiError, apiQuery, callApi } from "#/lib/api";
import { SESSION } from "#/lib/copy";
import { errorText, formatClock, formatFullDateTime, shortId } from "#/lib/format";
import { INLINE_LINK } from "#/lib/inline-link";
import { type ProjectScopes, useProject, useProjectScopes } from "#/lib/project";
import { untrustedPlain } from "#/lib/untrusted-text";
import { Button } from "@/components/ui/button";
import { FormAlert } from "@/components/ui/form-field";
import {
	decider,
	decisionState,
	OPERATION_STATUS,
	orderOperations,
	pathTarget,
	requestPath,
} from "./pending-operations";

const COPY = SESSION.operations;

/**
 * 会话页右栏最上面的「待批准的操作」（#496）：这个会话的会话令牌越权、存成待批准的操作的请求，一条一张卡片——种类、原请求（方法和路径，
 * 路径里的场景、运行 ID 链到场景页、运行监控；查询参数只写名字）、这一条要做的（控制面算好的几行，不含值）、越权的原因、谁发起、什么时候；待批准的有「批准」「拒绝」，处理过的写结果（谁处理的、
 * 执行的状态码、失败作废失效的原因）。待批准的排在前面。一条都没有时整块不画（不为它占位）；全部处理过时收成一行「待批准的操作
 * N 条已处理」，点开才看卡片（#1084：处理完的卡片不该一直占着右栏最上面，把成果挤下去）。
 *
 * - **为什么在右栏最上面、不在成果里**：成果是这个会话已经做成的事；待批准的操作还没做，要人处理，是右栏里唯一要人动手的东西。
 *   窄窗口里右栏收到时间线下面、最高四成窗口高、超出的在里面滚，放在最上面才不会被开关、勾选和成果挤到看不见的地方。
 * - **数据**：`GET /sessions/:id/operations`（全部状态，新的在前）。打开时读一次；会话事件流推来 `operation` 事件（`signal` 变了）时
 *   重新读：卡片要的发起人、原因、处理的人不在事件里。批准、拒绝之后也重新读。读不到时写原因和「重试」；404（会话没有了）不写，
 *   页面自己会回到列表。
 * - **按钮**：当前用户没有这一种要的范围（`decisionState`）时不可用（仍可聚焦，读屏读得到原因），下面写缺什么。范围是当前用户在
 *   **会话所属项目**里的（`useProjectScopes`：`GET /projects` 里那一项），不是 `CurrentUser.scopes`（只是默认项目里的）；还没读到、
 *   读失败了（哪怕缓存里有上次读到的）、项目不在清单里时不知道，按钮也不可用、写原因，不当作有权限等服务端拒绝。批准、拒绝出错（403、409 已经处理过、409 发起人已经没有权限）
 *   时把服务端的说明写在卡片上，并重新读一次（状态可能已经变了）。按钮随处理消失时焦点交给这张卡片。
 * - 发起人、处理的人的名字、路径、要做的几行、原因和结果的原因都当作别人写的文字：路径是会话令牌发的请求，要做的几行里有节点 ID、
 *   预设名，原因里拼着场景名和原请求的响应里的说明。
 */
export function PendingOperations({
	sessionId,
	project,
	signal,
}: {
	sessionId: string;
	project: string;
	/** 最近一条 `operation` 事件的序号（`useSessionTimeline` 的 `operationsSeq`）：变了就重新读。 */
	signal: number;
}) {
	const client = useQueryClient();
	const options = useMemo(
		() => apiQuery(pendingOperationsApi.listSession, { params: { id: sessionId }, query: {} }),
		[sessionId],
	);
	const list = useQuery({
		...options,
		// 会话没有了（404）不重试：页面会回到列表。
		retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 2,
	});
	const queryKey = options.queryKey;
	useEffect(() => {
		if (signal > 0) void client.invalidateQueries({ queryKey });
	}, [signal, client, queryKey]);
	// 当前用户在会话所属项目里的范围；不知道（还没读到、读失败了，哪怕缓存里有上次的、不在项目里）时按钮不可用。
	const scopes = useProjectScopes(project);
	const headingId = useId();
	const listId = useId();
	// 全部处理过时（没有待批准的）整块收成一行，点开才看卡片（#1084）；有待批准的时候总是展开。
	// 在这一页上看到过待批准的（刚批准、拒绝完）时保持展开：处理的人要看到结果，下次打开再收起。
	const [showDone, setShowDone] = useState(false);
	const pendingNow = list.data?.operations.filter((o) => o.status === "pending").length ?? 0;
	useEffect(() => {
		if (pendingNow > 0) setShowDone(true);
	}, [pendingNow]);

	if (list.isPending) return null;
	if (list.isError) {
		if (list.error instanceof ApiError && list.error.status === 404) return null;
		return (
			<div data-testid="pending-operations" className="mb-4 flex flex-col items-start gap-1">
				<FormAlert className="text-xs">{`${COPY.loadFailed}${errorText(list.error)}`}</FormAlert>
				<Button type="button" variant="ghost" size="sm" onClick={() => void list.refetch()}>
					{COPY.retry}
				</Button>
			</div>
		);
	}
	const operations = orderOperations(list.data.operations);
	if (operations.length === 0) return null;
	const pending = operations.filter((operation) => operation.status === "pending").length;
	if (pending === 0) {
		return (
			<section
				aria-labelledby={headingId}
				data-testid="pending-operations"
				className="mb-4 min-w-0"
			>
				<h2 id={headingId} className="m-0 text-sm font-semibold text-fg-1">
					<button
						type="button"
						data-testid="pending-operations-toggle"
						aria-expanded={showDone}
						aria-controls={showDone ? listId : undefined}
						onClick={() => setShowDone((v) => !v)}
						className="flex w-full cursor-pointer items-baseline gap-2 text-left hover:text-fg-2"
					>
						<ChevronRightIcon
							aria-hidden
							className="size-3.5 flex-none self-center text-fg-3 transition-[rotate] duration-(--motion-base) ease-(--motion-ease-out) motion-reduce:transition-none"
							style={{ rotate: showDone ? "90deg" : "0deg" }}
						/>
						{COPY.title}
						<span className="text-xs font-normal text-fg-3">
							{COPY.doneCount(operations.length)}
						</span>
					</button>
				</h2>
				{showDone && (
					<ul id={listId} className="m-0 mt-2 flex list-none flex-col gap-1.5 p-0">
						{operations.map((operation) => (
							<OperationCard
								key={operation.id}
								operation={operation}
								scopes={scopes}
								onSettled={() => void client.invalidateQueries({ queryKey })}
							/>
						))}
					</ul>
				)}
			</section>
		);
	}
	return (
		<section aria-labelledby={headingId} data-testid="pending-operations" className="mb-4 min-w-0">
			<h2
				id={headingId}
				className="m-0 mb-2 flex items-baseline gap-2 text-sm font-semibold text-fg-1"
			>
				{COPY.title}
				<span
					data-testid="pending-operations-count"
					title={COPY.pendingCount(pending)}
					className="font-mono text-xs font-normal text-warn-fg"
				>
					<span className="sr-only">{COPY.pendingCount(pending)}</span>
					<span aria-hidden>{pending}</span>
				</span>
			</h2>
			<ul className="m-0 flex list-none flex-col gap-1.5 p-0">
				{operations.map((operation) => (
					<OperationCard
						key={operation.id}
						operation={operation}
						scopes={scopes}
						onSettled={() => void client.invalidateQueries({ queryKey })}
					/>
				))}
			</ul>
		</section>
	);
}

type Verb = "approve" | "reject";

/** 一条操作的卡片。 */
function OperationCard({
	operation,
	scopes,
	onSettled,
}: {
	operation: PendingOperationView;
	scopes: ProjectScopes;
	/** 批准、拒绝之后（成没成都）：重新读清单。 */
	onSettled: () => void;
}) {
	const status = OPERATION_STATUS[operation.status];
	const decision = decisionState(operation, scopes);
	const who = decider(operation);
	const reasonId = useId();
	const decide = useMutation({
		mutationFn: (verb: Verb) =>
			callApi(verb === "approve" ? pendingOperationsApi.approve : pendingOperationsApi.reject, {
				params: { id: operation.session_id, operation: operation.id },
			}),
		onSettled,
	});
	const cardSelector = `[data-operation-card="${operation.id}"]`;
	return (
		<li
			data-testid="pending-operation"
			data-operation-card={operation.id}
			data-status={operation.status}
			// 按钮随处理消失时焦点交给这张卡片（`data-focus-successor`）。
			tabIndex={-1}
			className="flex min-w-0 flex-col gap-1 rounded-md border border-border-soft bg-surface px-2.5 py-2 text-xs"
		>
			<div className="flex min-w-0 items-center gap-2">
				<StatusPill kind={status.kind} className="min-w-0 flex-1">
					<span data-testid="pending-operation-status">{status.text}</span>
				</StatusPill>
				<time
					dateTime={operation.created_at}
					title={formatFullDateTime(operation.created_at)}
					className="flex-none font-mono text-fg-3"
				>
					{formatClock(operation.created_at)}
				</time>
			</div>
			<p data-testid="pending-operation-kind" className="m-0 font-medium text-fg-1">
				{APPROVABLE_KIND_LABELS[operation.kind]}
			</p>
			<RequestLine method={operation.method} path={operation.path} />
			<Summary summary={operation.summary} />
			<p data-testid="pending-operation-reason" className="m-0 wrap-anywhere text-fg-2">
				{COPY.reason}
				<UntrustedText text={operation.reason} />
			</p>
			<p data-testid="pending-operation-requested" className="m-0 wrap-anywhere text-fg-3">
				<UntrustedText text={operation.requested_by} />
				{COPY.requested}
			</p>
			{who !== null && (
				<p data-testid="pending-operation-decided" className="m-0 wrap-anywhere text-fg-3">
					<UntrustedText text={who.by} />
					{who.verb}
					{operation.decided_at !== null && (
						<>
							{" · "}
							<time
								dateTime={operation.decided_at}
								title={formatFullDateTime(operation.decided_at)}
								className="font-mono"
							>
								{formatClock(operation.decided_at)}
							</time>
						</>
					)}
					{operation.result !== null && (
						<>
							{" · "}
							<span className="font-mono">{COPY.resultStatus(operation.result.status)}</span>
						</>
					)}
				</p>
			)}
			{operation.outcome !== null && (
				<p data-testid="pending-operation-outcome" className="m-0 wrap-anywhere text-fg-2">
					{COPY.outcome}
					<UntrustedText text={operation.outcome} />
				</p>
			)}
			{decision.show && (
				<div className="mt-1 flex flex-col gap-1">
					<div className="flex items-center gap-2">
						{(["approve", "reject"] as const).map((verb) => {
							const busy = decide.isPending && decide.variables === verb;
							return (
								<Button
									key={verb}
									type="button"
									size="sm"
									variant={verb === "approve" ? "default" : "ghost"}
									data-testid={`pending-operation-${verb}`}
									title={verb === "approve" ? COPY.approveTitle : COPY.rejectTitle}
									// 不可用时仍可聚焦（aria-disabled）：读屏读得到下面写的原因；请求在路上时焦点也不丢。
									disabled={!decision.enabled || decide.isPending}
									focusableWhenDisabled
									aria-describedby={decision.enabled ? undefined : reasonId}
									className="aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
									onClick={() => decide.mutate(verb)}
									data-focus-successor={cardSelector}
								>
									{busy
										? verb === "approve"
											? COPY.approving
											: COPY.rejecting
										: verb === "approve"
											? COPY.approve
											: COPY.reject}
								</Button>
							);
						})}
					</div>
					{!decision.enabled && (
						<p id={reasonId} data-testid="pending-operation-no-scope" className="m-0 text-fg-3">
							{decision.reason}
						</p>
					)}
				</div>
			)}
			{decide.isError && (
				<FormAlert className="text-xs">
					{decide.variables === "approve" ? COPY.approveFailed : COPY.rejectFailed}
					<ErrorMessage error={decide.error} />
				</FormAlert>
			)}
		</li>
	);
}

/**
 * 这一条要做的（控制面存操作时算好的，`OperationSummary`）：
 * - 算出来了：逐行、逐段画。固定文案照写；成员写的段（场景名、节点 ID、字段路径、预设名）每一段单独经不可信文字的组件，
 *   在自己的边界上处理（拼成句子再检查的话，名字开头的不可见字符跟在「「」后面就认不出来了）。
 * - 算不出来：醒目写一句，不藏掉；按钮照常可用（批准执行时保存路径自己会检查）。
 * - 没有摘要：不画。
 */
function Summary({ summary }: { summary: OperationSummary }) {
	if (summary.state === "none") return null;
	if (summary.state === "unavailable") {
		return (
			<p
				data-testid="pending-operation-summary-unavailable"
				role="note"
				className="m-0 border-l-2 border-warn-line py-0.5 pl-2 font-medium text-warn-fg"
			>
				{COPY.summaryUnavailable}
			</p>
		);
	}
	return (
		<ul
			data-testid="pending-operation-summary"
			aria-label={COPY.summary}
			className="m-0 flex list-none flex-col gap-0.5 border-l border-border-soft py-0.5 pl-2 text-fg-2"
		>
			{summary.lines.map((line, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: 几行是控制面按接口算的，可能重复，顺序不变，用位置做 key。
				<li key={index} className="wrap-anywhere">
					{line.map((segment, at) =>
						"text" in segment ? (
							// biome-ignore lint/suspicious/noArrayIndexKey: 一行里的段顺序不变。
							<Fragment key={at}>{segment.text}</Fragment>
						) : (
							// biome-ignore lint/suspicious/noArrayIndexKey: 一行里的段顺序不变。
							<UntrustedText key={at} text={segment.member} />
						),
					)}
				</li>
			))}
		</ul>
	);
}

/**
 * 原请求：方法和路径（等宽）。查询参数只写名字、不写值（`requestPath`），正文和悬停提示都是。路径以 `/orchestrations/<ID>` 或
 * `/runs/<ID>` 开头时这段 ID 写前 8 位加「…」、链到场景页、运行监控（整个 UUID 在 18rem 的一栏里要占两行多）；完整的路径在悬停提示里。
 * 路径是会话令牌发的请求的实际路径（助手决定得了），ID 之后的部分、认不出的路径和提示里的全文按别人写的文字显示。
 */
function RequestLine({ method, path: raw }: { method: string; path: string }) {
	const path = requestPath(raw);
	const target = pathTarget(path);
	// 链到会话所在的项目（页面所在的项目，会话页已经核对过）：会话令牌只能写自己项目里的场景和运行。
	const project = useProject();
	return (
		<p
			data-testid="pending-operation-request"
			title={`${method} ${untrustedPlain(path)}`}
			className="m-0 font-mono wrap-anywhere text-fg-2"
		>
			<span className="sr-only">{COPY.request} </span>
			{method}{" "}
			{target === null ? (
				<UntrustedText text={path} />
			) : (
				<>
					{target.before}
					<Link
						{...(target.kind === "scenario"
							? { to: "/p/$project/orchestrations/$id", title: COPY.openScenario }
							: { to: "/p/$project/runs/$id", title: COPY.openRun })}
						params={{ project, id: target.id }}
						data-slot="operation-target"
						className={INLINE_LINK}
					>
						{`${shortId(target.id)}…`}
					</Link>
					<UntrustedText text={target.after} />
				</>
			)}
		</p>
	);
}
