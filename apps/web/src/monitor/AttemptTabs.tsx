/** 运行监控底部面板里按尝试看的三个页签：尝试、输入输出、产物（BottomPanel.tsx 用）。 */
import type { ErrorKind } from "@sfly/orchestration";
import {
	type AttemptView,
	artifactsApi,
	type NodeRunView,
	parseArtifactUrl,
	type RunView,
	runsApi,
	type StoredOrchestrationDocument,
} from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ErrorMessage } from "#/components/feedback/error-message";
import { NodeName } from "#/components/node-name";
import { nodeStatusView, StatusPill } from "#/components/status";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { apiQuery, apiUrl } from "#/lib/api";
import { cn } from "#/lib/cn";
import { attemptLabel, ERROR_LOCATION_LABEL, MESSAGE } from "#/lib/copy";
import {
	formatBytes,
	formatClock,
	formatDuration,
	formatFullDateTime,
	TIME_NOT_RECORDED,
} from "#/lib/format";
import { INLINE_LINK } from "#/lib/inline-link";
import { NODE_STATUS } from "#/lib/node-status";
import { nodeNameParts } from "#/lib/run-names";
import {
	fixed,
	type TextPart,
	untrusted,
	untrustedPartsPlain,
	untrustedPlain,
} from "#/lib/untrusted-text";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { DownloadIcon } from "@/components/ui/icon";
import { attemptAgentTimes } from "./attempt-clock";
import { Hint } from "./Hint";
import { useTimeAxis } from "./monitor-state";
import { type NodeRef, nodeKey } from "./node-ref";
import { QueueWaitNote } from "./QueueWaitNote";
import {
	documentNodes,
	MASK,
	orderedChains,
	secretInputKeys,
	secretParams,
	stoppedSubflowLabel,
} from "./run-model";

// 控制面可能报出这里还不认识的种类（接口里是字符串），没有标签时照写种类。
const ERROR_KIND_LABEL: Record<ErrorKind, string> = {
	node_error: "节点错误",
	timeout: "超时",
	agent_lost: "Agent 断线",
	env_error: "环境错误",
	config_error: "配置错误",
};

/** 「显示名称（节点 ID） 还没有执行」：显示名称、节点 ID 是成员写的，各自是一段。 */
export const noAttempt = (node: NodeRunView) => (
	<>
		<UntrustedParts parts={nodeNameParts(node)} /> {NODE_STATUS[node.status].notRun}
	</>
);

/** 错误信息里空行之后是堆栈（Agent 拼接 message 与 traceback）。 */
function splitError(message: string): { message: string; stack: string | null } {
	const at = message.indexOf("\n\n");
	return at < 0
		? { message, stack: null }
		: { message: message.slice(0, at), stack: message.slice(at + 2) };
}

export function AttemptsTab({
	run,
	node,
	selected,
	filter,
	doc,
}: {
	run: RunView;
	node: NodeRunView | undefined;
	selected: NodeRef | null;
	filter: ReadonlySet<string> | null;
	doc: StoredOrchestrationDocument | undefined;
}) {
	const { now } = useTimeAxis();
	// 没选节点时列出有重试或失败的节点（有节点筛选时只列筛选中的）。
	const nodes = node
		? [node]
		: orderedChains(run)
				.flatMap((c) =>
					c.nodes.filter(
						(n) => !filter || filter.has(nodeKey({ chainInstanceId: c.id, nodeId: n.node_id })),
					),
				)
				.filter((n) => n.attempts.length > 1 || n.attempts.some((a) => a.error));
	if (nodes.length === 0) {
		return <Hint>{selected ? noAttempt(node as NodeRunView) : "没有重试或失败的节点。"}</Hint>;
	}
	const cards = nodes.flatMap((n) => n.attempts.map((a) => ({ n, a })));
	if (cards.length === 0) return <Hint>{noAttempt(nodes[0] as NodeRunView)}</Hint>;
	return (
		<div className="grid h-full auto-rows-min grid-cols-[repeat(auto-fill,minmax(380px,1fr))] gap-2 overflow-auto p-3">
			{cards.map(({ n, a }) => {
				const status = nodeStatusView(a.status);
				const error = a.error ? splitError(a.error.message) : null;
				const end = a.ended_at ? Date.parse(a.ended_at) : now;
				// 时钟偏差达到阈值时，开始和结束除了控制面时间还给出 Agent 时间（ADR 0018）。
				const agentTimes = attemptAgentTimes(a);
				return (
					<article
						key={a.task_id}
						aria-label={untrustedPartsPlain([
							...nodeNameParts(n),
							fixed` `,
							untrusted(attemptLabel(a.attempt)),
						])}
						className={cn(
							"rounded-lg border bg-background p-2 text-meta",
							a.error ? "border-danger" : "border-border",
						)}
					>
						<header className="flex items-center gap-2">
							{/* 卡片很窄：显示名称优先，放不下时先收起节点 ID，名称占满再截断（和时间线的名称列一样）。 */}
							<NodeName node={n} priority="name" />
							<b className="flex-none font-semibold">{attemptLabel(a.attempt)}</b>
							<StatusPill kind={status.kind}>{status.label}</StatusPill>
							<span className="ml-auto flex-none font-mono text-mono-sm text-muted-foreground">
								<UntrustedText text={a.agent ?? "控制面"} /> ·{" "}
								{a.started_at ? formatClock(a.started_at) : "未开始"} ·{" "}
								{a.started_at ? formatDuration(end - Date.parse(a.started_at)) : "—"}
							</span>
						</header>
						{a.queue_wait && (
							<p className="m-0 mt-2 text-meta text-ink-subtle">
								<QueueWaitNote wait={a.queue_wait} queuedAt={a.queued_at} now={now} />
							</p>
						)}
						{agentTimes && (
							// 每一头的说明不在中间断开：换行只落在标点后面，不会剩下一个「天」字。
							<p className="m-0 mt-2 text-meta text-warn">
								这个任务执行期间 Agent 时间与控制面不一致：
								{agentTimes.details.map((part, i) => (
									<span key={part} className="whitespace-nowrap">
										{part}
										{i < agentTimes.details.length - 1 && "，"}
									</span>
								))}
							</p>
						)}
						<dl className="m-0 mt-2 grid grid-cols-[48px_1fr] gap-x-2 font-mono text-mono text-ink-subtle [&_dt]:font-sans [&_dt]:text-muted-foreground">
							<dt>排队</dt>
							<dd className="m-0">{formatClock(a.queued_at)}</dd>
							<dt>开始</dt>
							<dd className="m-0">
								{a.started_at ? formatClock(a.started_at) : "—"}
								{agentTimes?.start && (
									<span data-agent-time>（Agent 时间 {formatFullDateTime(agentTimes.start)}）</span>
								)}
							</dd>
							{n.kind === "stop_subflow" && stoppedSubflowLabel(doc, n.node_id) !== undefined && (
								<>
									<dt>停止</dt>
									<dd className="m-0 font-sans">
										<UntrustedParts parts={stoppedSubflowLabel(doc, n.node_id) as TextPart[]} />
									</dd>
								</>
							)}
							<dt>结束</dt>
							<dd className="m-0">
								{a.ended_at ? formatClock(a.ended_at) : "—"}
								{agentTimes?.end && (
									<span data-agent-time>（Agent 时间 {formatFullDateTime(agentTimes.end)}）</span>
								)}
							</dd>
						</dl>
						{a.error && error && (
							<div className="mt-2">
								<div className="flex items-center gap-2">
									<Badge variant="danger" title={untrustedPlain(a.error.kind)}>
										<UntrustedText
											text={ERROR_KIND_LABEL[a.error.kind as ErrorKind] ?? a.error.kind}
										/>
										<code className="font-mono">
											<UntrustedText text={a.error.kind} />
										</code>
									</Badge>
								</div>
								<p className="m-0 mt-1 text-danger">
									<UntrustedText mode="text" text={error.message || "（没有错误信息）"} />
								</p>
								{a.error.location && (
									<p
										data-testid="attempt-error-location"
										className="m-0 mt-1 font-mono text-mono text-ink-subtle"
									>
										{ERROR_LOCATION_LABEL}：<UntrustedText text={a.error.location} />
									</p>
								)}
								{error.stack && (
									<pre className="m-0 mt-2 max-h-80 overflow-auto rounded-md bg-surface-inset p-2 font-mono text-mono wrap-anywhere whitespace-pre-wrap text-ink-subtle">
										<UntrustedText mode="text" text={error.stack} />
									</pre>
								)}
							</div>
						)}
					</article>
				);
			})}
		</div>
	);
}

/** 产物引用（对 Agent 可见的完整地址，控制面用 `artifactUrl` 拼的）对应的浏览器下载地址；不是产物引用时为 null。 */
const artifactRefPath = (value: string) => {
	const ref = parseArtifactUrl(value);
	return ref && artifactDownloadPath(ref.taskId, ref.name);
};

const artifactDownloadPath = (taskId: string, name: string) =>
	apiUrl(artifactsApi.download, { params: { id: taskId, "*": name } });
const artifactPreviewPath = (taskId: string, name: string) =>
	apiUrl(artifactsApi.preview, { params: { id: taskId, "*": name } });

/**
 * JSON 展示；字符串值是产物引用时显示为下载链接。字符串（键和值）是别人写的：`JSON.stringify` 只转义 U+0020 以下的控制字符，
 * 行分隔符、改变文字方向的字符、零宽字符都留在里面，所以每个字符串各自过 `UntrustedText`（方向隔离在这个字符串里，
 * 不带乱外面的括号和缩进）；字符串之外只有括号、冒号、逗号、数字、空白，原样显示。
 */
function JsonBlock({ value }: { value: unknown }) {
	const text = JSON.stringify(value, null, 2) ?? "";
	const parts: ReactNode[] = [];
	let last = 0;
	for (const m of text.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
		parts.push(text.slice(last, m.index));
		const path = artifactRefPath(JSON.parse(m[0]) as string);
		parts.push(
			path ? (
				<a key={m.index} href={path} download className={INLINE_LINK} title="下载产物">
					<UntrustedText mode="text" text={m[0]} />
				</a>
			) : (
				<UntrustedText key={m.index} mode="text" text={m[0]} />
			),
		);
		last = m.index + m[0].length;
	}
	parts.push(text.slice(last));
	return (
		<pre className="m-0 overflow-auto rounded-md border border-border bg-surface-inset p-2 font-mono text-mono whitespace-pre text-foreground">
			{parts}
		</pre>
	);
}

/** 运行视图里被省略的输入、输出的大小（向上取整到 KiB 的字节数）：「约 17 KB」。 */
const omittedSize = (bytes: number) =>
	bytes >= 1024 * 1024
		? `约 ${(bytes / 1024 / 1024).toFixed(1)} MB`
		: `约 ${Math.round(bytes / 1024)} KB`;

/**
 * 运行视图里被省略的大输入或输出（#633）：写明大小，点「加载」才取全文；加载中、加载失败（可以重试）各有自己的样子。
 * 运行视图只给大小，不给内容：打开页面不会因为几十个大输出把响应撑到几十 MB。
 */
function OmittedValue({
	bytes,
	loading,
	error,
	onLoad,
}: {
	bytes: number;
	loading: boolean;
	error: string | null;
	onLoad: () => void;
}) {
	return (
		<div
			data-testid="io-omitted"
			className="flex flex-wrap items-center gap-2 text-meta text-muted-foreground"
		>
			{/* 不说为什么被省略（单个太大，或者整份视图里这一份放不下）：两种情况是同一句。 */}
			<span>没有随运行一起返回（{omittedSize(bytes)}）。</span>
			{/* 加载中用 aria-disabled 而不是 disabled：键盘按下去之后焦点还在这个按钮上，不会掉到页面上。 */}
			<Button
				size="sm"
				aria-disabled={loading || undefined}
				className="aria-disabled:cursor-wait aria-disabled:bg-disabled-bg aria-disabled:text-disabled-fg"
				onClick={loading ? undefined : onLoad}
			>
				{loading ? "加载中…" : error ? "重试" : "加载"}
			</Button>
			{error && (
				<span role="alert" className="text-danger">
					无法加载：{error}
				</span>
			)}
		</div>
	);
}

export function IoTab({
	node,
	attempt,
	doc,
}: {
	node: NodeRunView | undefined;
	attempt: AttemptView | undefined;
	doc: StoredOrchestrationDocument | undefined;
}) {
	const secretKeys = useMemo(
		() =>
			node ? secretInputKeys(documentNodes(doc).get(node.node_id), secretParams(doc)) : new Set(),
		[node, doc],
	);
	// 被省略的大输入、输出：点「加载」才取这次尝试的全文（输入和输出一起来）。取回的按任务缓在查询缓存里，
	// 运行还在变（事件流推来新的视图）、切到别的尝试再回来，已经加载的都不丢。
	// 注意：执行中的尝试，输入在派发时写下，输出到结束才写：执行中取到的全文里输出是 null。所以「取到了没有」按输入、输出各自看：
	// 视图说这一项被省略、缓存里这一项却是空的，就是还没取到（尝试结束之后输出被省略了），照样显示占位，点「加载」重新取。
	const [requested, setRequested] = useState<string | null>(null);
	const taskId = attempt?.task_id;
	const full = useQuery({
		...apiQuery(runsApi.taskIo, { params: { id: taskId ?? "" } }),
		enabled: taskId !== undefined && requested === taskId,
		// 已经结束的尝试的输入输出写下就不再变；执行中取到的不算数的部分由上面「各自看」处理。
		staleTime: Number.POSITIVE_INFINITY,
	});
	// 用键盘按「加载」之后，加载出来的内容取代了按钮：焦点不能落到页面上，移到那一栏的内容上。
	const [focusAfter, setFocusAfter] = useState<{
		taskId: string;
		side: "inputs" | "outputs";
	} | null>(null);
	const inputsBox = useRef<HTMLDivElement>(null);
	const outputsBox = useRef<HTMLDivElement>(null);
	const fullInputs = full.data?.inputs ?? null;
	const fullOutputs = full.data?.outputs ?? null;
	const inputsMissing = attempt?.inputs_omitted_bytes != null && fullInputs === null;
	const outputsMissing = attempt?.outputs_omitted_bytes != null && fullOutputs === null;
	useEffect(() => {
		if (!focusAfter || focusAfter.taskId !== taskId) return;
		const missing = focusAfter.side === "inputs" ? inputsMissing : outputsMissing;
		if (missing) return;
		(focusAfter.side === "inputs" ? inputsBox : outputsBox).current?.focus();
		setFocusAfter(null);
	}, [focusAfter, taskId, inputsMissing, outputsMissing]);
	if (!node) return <Hint>在时间线上选中一个节点，查看它已解析的输入和输出。</Hint>;
	if (!attempt) return <Hint>{noAttempt(node)}</Hint>;
	const load = (side: "inputs" | "outputs") => {
		setFocusAfter({ taskId: attempt.task_id, side });
		if (requested === attempt.task_id) void full.refetch();
		else setRequested(attempt.task_id);
	};
	const loading = requested === attempt.task_id && full.isFetching;
	const error = !full.data && full.isError ? full.error.message : null;
	const placeholder = (bytes: number, side: "inputs" | "outputs") => (
		<OmittedValue bytes={bytes} loading={loading} error={error} onLoad={() => load(side)} />
	);
	// 被省略的内容取到之后用全文；没取到之前是占位。
	const rawInputs = attempt.inputs_omitted_bytes === null ? attempt.inputs : fullInputs;
	const outputs = attempt.outputs_omitted_bytes === null ? attempt.outputs : fullOutputs;
	const inputs =
		rawInputs &&
		Object.fromEntries(
			Object.entries(rawInputs).map(([k, v]) => [k, secretKeys.has(k) ? MASK : v]),
		);
	return (
		<div className="grid h-full grid-cols-2 gap-2 overflow-auto p-3">
			<div ref={inputsBox} tabIndex={-1} className="min-w-0">
				<h3 className="m-0 mb-2 text-caption font-medium text-muted-foreground">
					输入（已解析，secret 值已打码）
				</h3>
				{inputsMissing ? (
					placeholder(attempt.inputs_omitted_bytes as number, "inputs")
				) : inputs ? (
					<JsonBlock value={inputs} />
				) : (
					<p className="m-0 text-meta text-muted-foreground">派发时才解析输入。</p>
				)}
			</div>
			<div ref={outputsBox} tabIndex={-1} className="min-w-0">
				<h3 className="m-0 mb-2 text-caption font-medium text-muted-foreground">输出</h3>
				{outputsMissing ? (
					placeholder(attempt.outputs_omitted_bytes as number, "outputs")
				) : outputs ? (
					<JsonBlock value={outputs} />
				) : (
					<p className="m-0 text-meta text-muted-foreground">
						{attempt.ended_at ? "没有输出。" : "节点尚未结束。"}
					</p>
				)}
			</div>
		</div>
	);
}

/** 打开中的产物预览：类型由控制面的响应头决定（这里不猜扩展名）。带上是哪个任务的，换尝试后旧的不再显示。 */
type PreviewView = { taskId: string; name: string } & (
	| { kind: "loading" }
	| { kind: "unavailable"; message: string }
	| { kind: "text"; text: string; size: number; truncated: boolean }
	| { kind: "image"; url: string; size: number }
	| { kind: "html"; url: string; size: number }
);

export function ArtifactsTab({ attempt }: { attempt: AttemptView }) {
	// 状态变化（尤其是结束）时重新加载：产物在上报结果之前上传完。
	const query = useQuery(apiQuery(artifactsApi.list, { params: { id: attempt.task_id } }));
	const { refetch } = query;
	// biome-ignore lint/correctness/useExhaustiveDependencies: 状态变化时重新获取
	useEffect(() => void refetch(), [attempt.status, refetch]);
	const [preview, setPreview] = useState<PreviewView | null>(null);
	// 晚到的响应按序号丢掉，不覆盖新选中的那个；换了尝试，旧的预览也不显示。
	const opening = useRef(0);
	const shown = preview?.taskId === attempt.task_id ? preview : null;
	const open = async (name: string) => {
		const token = opening.current + 1;
		opening.current = token;
		const { task_id: taskId } = attempt;
		const url = artifactPreviewPath(taskId, name);
		setPreview({ taskId, name, kind: "loading" });
		let response: Response;
		try {
			response = await fetch(url);
		} catch {
			if (token === opening.current) {
				setPreview({
					taskId,
					name,
					kind: "unavailable",
					message: "打不开这个产物，请下载后查看。",
				});
			}
			return;
		}
		if (token !== opening.current) {
			void response.body?.cancel();
			return;
		}
		const size = Number(response.headers.get("x-sfly-artifact-size") ?? "0");
		if (!response.ok) {
			const body = (await response.json().catch(() => null)) as {
				error?: { message?: string };
			} | null;
			setPreview({
				taskId,
				name,
				kind: "unavailable",
				message: body?.error?.message ?? "这个产物不能预览，请下载后查看。",
			});
			return;
		}
		const type = response.headers.get("content-type") ?? "";
		// 图片和 HTML 交给浏览器按地址取（HTML 要的是整份文档和它的响应头），手上这份只用来认类型。
		if (type.startsWith("text/html") || type.startsWith("image/")) {
			void response.body?.cancel();
			setPreview(
				type.startsWith("text/html")
					? { taskId, name, kind: "html", url, size }
					: { taskId, name, kind: "image", url, size },
			);
			return;
		}
		const text = await response.text();
		if (token !== opening.current) return;
		setPreview({
			taskId,
			name,
			kind: "text",
			text,
			size,
			truncated: response.headers.get("x-sfly-artifact-truncated") === "true",
		});
	};

	if (query.error)
		return (
			<Hint>
				无法加载产物：
				<ErrorMessage error={query.error} />
			</Hint>
		);
	if (!query.data) return <Hint>{MESSAGE.loading}</Hint>;
	if (query.data.expired) return <Hint>这次运行的产物已超过保留期，已被清理。</Hint>;
	if (query.data.artifacts.length === 0) return <Hint>这次尝试没有产物。</Hint>;
	return (
		<div className="flex h-full min-h-0 flex-col">
			{shown && <ArtifactPreview view={shown} onClose={() => setPreview(null)} />}
			<ul aria-label="产物" className="m-0 min-h-0 flex-1 list-none overflow-auto p-3">
				{query.data.artifacts.map((a) => (
					<li
						key={a.name}
						className="mb-2 flex items-center gap-3 rounded-lg border border-border bg-background px-3 py-2"
					>
						<div className="min-w-0 flex-1">
							<div className="truncate text-body">
								<UntrustedText text={a.name} />
							</div>
							<div
								className="truncate font-mono text-mono-sm text-muted-foreground"
								title={a.sha256}
							>
								{formatBytes(a.size)} · sha256 {a.sha256.slice(0, 12)}
							</div>
						</div>
						{/* 主列是文件在 Agent 上的修改时间（Agent 时间），上传时间是控制面时间（ADR 0018）。 */}
						<div className="grid shrink-0 grid-cols-[auto_auto] gap-x-2 text-meta text-muted-foreground">
							<span>Agent 修改</span>
							<span
								title="文件在 Agent 上的修改时间（Agent 时间）"
								className={cn("font-mono", a.agent_modified_at && "text-fg")}
							>
								{a.agent_modified_at ? formatFullDateTime(a.agent_modified_at) : TIME_NOT_RECORDED}
							</span>
							<span>上传</span>
							<span title="上传到控制面的时间（控制面时间）" className="font-mono">
								{formatFullDateTime(a.created_at)}
							</span>
						</div>
						<Button
							size="sm"
							variant="ghost"
							onClick={() => void open(a.name)}
							aria-label={`预览 ${untrustedPlain(a.name)}`}
						>
							预览
						</Button>
						<a
							className={buttonVariants({ size: "sm" })}
							href={artifactDownloadPath(attempt.task_id, a.name)}
							download
							aria-label={`下载 ${untrustedPlain(a.name)}`}
						>
							<DownloadIcon />
							下载
						</a>
					</li>
				))}
			</ul>
		</div>
	);
}

/**
 * 一个产物的预览。文本（含 JSON、CSV）按不可信文字显示；图片直接给浏览器取；
 * HTML 关在 `sandbox="allow-scripts"` 的 iframe 里——控制面的响应还带着
 * `sandbox allow-scripts` 的 CSP（不给 `allow-same-origin`），两边取交集，页面拿不到平台的
 * Cookie 和同源接口。
 */
function ArtifactPreview({ view, onClose }: { view: PreviewView; onClose: () => void }) {
	return (
		<section
			aria-label="产物预览"
			className="max-h-[60%] shrink-0 overflow-auto border-b border-border bg-bg-subtle px-3 py-2"
		>
			<div className="mb-2 flex flex-wrap items-center gap-2">
				<span className="min-w-0 flex-1 truncate text-body">
					<UntrustedText text={view.name} />
				</span>
				{view.kind !== "loading" && view.kind !== "unavailable" && (
					<span className="font-mono text-mono-sm text-muted-foreground">
						{formatBytes(view.size)}
					</span>
				)}
				{view.kind === "html" && (
					<a
						className={buttonVariants({ size: "sm", variant: "ghost" })}
						href={view.url}
						target="_blank"
						rel="noopener"
						aria-label={`在新标签页打开 ${untrustedPlain(view.name)}`}
					>
						在新标签页打开
					</a>
				)}
				<Button size="sm" variant="ghost" onClick={onClose}>
					关闭预览
				</Button>
			</div>
			{view.kind === "loading" && <Hint>{MESSAGE.loading}</Hint>}
			{view.kind === "unavailable" && <Hint>{view.message}</Hint>}
			{view.kind === "text" && (
				<div>
					<pre className="m-0 max-h-72 overflow-auto rounded-md border border-border bg-background p-2 font-mono text-mono whitespace-pre-wrap wrap-anywhere text-foreground">
						<UntrustedText text={view.text} mode="text" />
					</pre>
					{view.truncated && (
						<p className="m-0 mt-2 text-meta text-muted-foreground">
							只显示了前面一部分（共 {formatBytes(view.size)}），完整内容请下载。
						</p>
					)}
				</div>
			)}
			{view.kind === "image" && (
				<img
					src={view.url}
					alt={`${untrustedPlain(view.name)} 的预览`}
					className="max-h-72 max-w-full rounded-md border border-border bg-background object-contain"
				/>
			)}
			{view.kind === "html" && (
				<div>
					<iframe
						sandbox="allow-scripts"
						src={view.url}
						title={`${untrustedPlain(view.name)} 的预览`}
						className="h-72 w-full rounded-md border border-border bg-white"
					/>
					<p className="m-0 mt-2 text-meta text-muted-foreground">
						页面在隔离的沙箱里打开：读不到平台的登录信息，也不能调用平台接口。
					</p>
				</div>
			)}
		</section>
	);
}
