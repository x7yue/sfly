import type { RunView } from "@sfly/schema";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { NodeNameInline } from "#/components/node-name";
import { StatusDot } from "#/components/status";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { attemptLabel, ERROR_LOCATION_LABEL, FAILURE_AREA, moreLabel } from "#/lib/copy";
import { formatClock } from "#/lib/format";
import { nodeNameParts } from "#/lib/run-names";
import { fixed, type TextPart, untrusted, untrustedPartsPlain } from "#/lib/untrusted-text";
import { Button } from "@/components/ui/button";
import { ChevronRightIcon, OctagonXIcon } from "@/components/ui/icon";
import type { OverviewTarget } from "./Overview";
import { allRunFailures, failureSummary, type RunFailure } from "./run-model";

/** 另有几个节点也失败了：最多列出这么多个，其余写「还有 N 个」。 */
export const MAX_OTHER_FAILURES = 3;

/** 一个失败的节点写成一段文字：别的子流程实例里的节点前面写子流程实例（同一个节点在几个实例里都失败时分得开）。 */
const failureLabel = (failure: RunFailure): TextPart[] => [
	...(failure.chain ? [...failure.chain, fixed` / `] : []),
	...nodeNameParts(failure.node),
];

const targetOf = (failure: RunFailure, tab?: OverviewTarget["tab"]): OverviewTarget => ({
	chainInstanceId: failure.ref.chainInstanceId,
	nodeId: failure.ref.nodeId,
	...(tab ? { tab } : {}),
});

/** 「显示名称（节点 ID）」，整段可以折行、不截断；别的子流程实例里的节点前面写子流程实例。 */
function FullNodeName({
	failure,
	withChain = false,
}: {
	failure: RunFailure;
	withChain?: boolean;
}) {
	return (
		<span className="wrap-anywhere">
			{withChain && failure.chain && (
				<>
					<UntrustedParts parts={failure.chain} />
					{" / "}
				</>
			)}
			<NodeNameInline node={failure.node} />
		</span>
	);
}

/**
 * 概览首屏的失败区域（PRODUCT 第一条：为什么失败任何时候都要一眼可见）：运行里已有节点最终失败时（失败的运行，
 * 或者运行还在进行）出现在链路上面，写出第一个失败的节点（GLOSSARY「第一个失败的节点」）、第几次尝试、失败时间、
 * 失败原因的一行（`errorHeadline`，完整显示、放不下就折行，超过 4 行的收起：一行摘要几乎总是一行，一个几千字的单行不该把链路挤出首屏，全文在「展开全文」里）和一步直达它的尝试、日志的按钮；
 * 失败原因下面一行写「出错位置：…」（节点的 `error.location`，有值才写）；
 * 错误信息的全文（含堆栈）、被收起的原因收在「展开全文」里，展开才看。
 *
 * 怎么成为首屏最突出的内容：位置在最上面；是概览里唯一铺着色底（`danger-bg`）和描边（`danger`）的块；
 * 节点名 `text-section`（20/28 600），比各区块的标题（`text-lead` 16/24 500）都大，原因 `text-body`；形状（八边形、菱形）
 * 和文字「失败」同时表达，强制颜色模式下色底没有了，描边、形状和文字仍在。按钮是中性的：白色主操作留给「再次运行」。
 * 还有别的节点失败时，在下面按失败的先后列出（点一下去它的尝试）。
 */
export function FailureArea({
	run,
	onOpen,
}: {
	run: RunView;
	onOpen: (target: OverviewTarget) => void;
}) {
	const [expanded, setExpanded] = useState(false);
	const fullId = useId();
	const headingId = useId();
	const [first, ...others] = allRunFailures(run);
	const reasonRef = useRef<HTMLParagraphElement>(null);
	const [clamped, setClamped] = useState(false);
	const reason = first?.message ?? "";
	// biome-ignore lint/correctness/useExhaustiveDependencies: ResizeObserver 只在尺寸变化时回调，文字变了要重新量
	useLayoutEffect(() => {
		const element = reasonRef.current;
		if (!element) return;
		const check = () => setClamped(element.scrollHeight > element.clientHeight + 1);
		check();
		const observer = new ResizeObserver(check);
		observer.observe(element);
		// 字体加载完字宽变了：后备字体下正好 4 行、加载后变成 5 行时元素的高度没变（4 行），ResizeObserver 不回调，
		// 文字被省略了却没有「展开全文」；字体就绪后再量一次。
		let active = true;
		void document.fonts.ready.then(() => {
			if (active) check();
		});
		return () => {
			active = false;
			observer.disconnect();
		};
	}, [reason]);
	if (!first) return null;
	const title =
		run.status === "failed"
			? FAILURE_AREA.title.failed
			: run.status === "running"
				? FAILURE_AREA.title.running
				: FAILURE_AREA.title.ended;
	const node = nodeNameParts(first.node);
	const hasFull = first.detail !== "" && first.detail !== first.message;
	// 展开看的全文：有堆栈等更多内容时是错误信息的全文，只是原因一行太长时就是这一行。
	const expandable = hasFull || clamped;
	const fullText = hasFull ? first.detail : first.message;
	return (
		<section
			aria-labelledby={headingId}
			data-testid="failure-area"
			className="flex flex-col gap-2.5 rounded-lg border border-danger bg-danger-bg px-4 py-3.5"
		>
			<div className="flex items-center gap-2 text-body-strong text-danger">
				<OctagonXIcon aria-hidden className="size-4 flex-none" />
				<h2 id={headingId} className="m-0 text-body-strong">
					{title}
				</h2>
				{first.endedAt && (
					<span className="ml-auto font-mono text-mono font-normal whitespace-nowrap text-ink-subtle">
						{FAILURE_AREA.failedAt(formatClock(first.endedAt))}
					</span>
				)}
			</div>
			<p
				data-testid="failure-node"
				className="m-0 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 text-section text-foreground"
			>
				<span className="flex items-baseline gap-2">
					<StatusDot kind="danger" className="self-center" />
					<FullNodeName failure={first} />
				</span>
				{first.attempt !== null && (
					<span className="text-meta font-normal text-ink-subtle">
						{attemptLabel(first.attempt)}
					</span>
				)}
				{first.chain && (
					<span className="text-meta font-normal text-muted-foreground">
						<UntrustedParts parts={first.chain} />
					</span>
				)}
			</p>
			{first.message && (
				<p
					ref={reasonRef}
					data-testid="failure-reason"
					data-clamped={clamped || undefined}
					// 最多 4 行（见上）：更长的在末尾省略，全文在「展开全文」里。
					className="m-0 line-clamp-4 max-w-full text-body text-pretty wrap-anywhere text-foreground"
				>
					<UntrustedText text={first.message} />
				</p>
			)}
			{first.location && (
				<p
					data-testid="failure-location"
					className="m-0 font-mono text-mono text-ink-subtle wrap-anywhere"
				>
					{ERROR_LOCATION_LABEL}：<UntrustedText text={first.location} />
				</p>
			)}
			<div className="flex flex-wrap items-center gap-2">
				<Button size="sm" onClick={() => onOpen(targetOf(first, "attempts"))}>
					<UntrustedParts parts={FAILURE_AREA.viewAttempts(node)} />
				</Button>
				<Button size="sm" onClick={() => onOpen(targetOf(first, "logs"))}>
					<UntrustedParts parts={FAILURE_AREA.viewLogs(node)} />
				</Button>
				{expandable && (
					<Button
						size="sm"
						variant="ghost"
						aria-expanded={expanded}
						aria-controls={expanded ? fullId : undefined}
						onClick={() => setExpanded((open) => !open)}
					>
						<ChevronRightIcon
							className="transition-[rotate] duration-(--dur-3) ease-out motion-reduce:transition-none"
							style={{ rotate: expanded ? "90deg" : "0deg" }}
						/>
						{FAILURE_AREA.fullMessage(expanded)}
					</Button>
				)}
			</div>
			{expandable && expanded && (
				<pre
					id={fullId}
					data-testid="failure-full"
					className="m-0 max-h-80 overflow-auto rounded-md border border-border bg-surface-inset p-3 font-mono text-mono wrap-anywhere whitespace-pre-wrap text-foreground"
				>
					<UntrustedText text={fullText} mode="text" />
				</pre>
			)}
			{others.length > 0 && <OtherFailures failures={others} onOpen={onOpen} />}
		</section>
	);
}

/**
 * 运行还在进行时新出现的节点失败：运行状态没有变，顶栏的状态播报不会读出来。这个播报区域一直挂在概览里（先于失败出现，
 * 读屏才会读它里面后来写进去的字），第一个失败的节点出现时礼貌地读一句；运行已经结束时由顶栏的状态播报（「失败」）。
 */
export function FailureAnnouncer({ run }: { run: RunView }) {
	const [first] = allRunFailures(run);
	const text =
		run.status === "running" && first
			? untrustedPartsPlain([
					untrusted(FAILURE_AREA.title.running),
					fixed`：`,
					...failureSummary(first),
				])
			: "";
	return (
		<output aria-live="polite" className="sr-only">
			{text}
		</output>
	);
}

/** 另有别的节点失败：按失败的先后列出，点一下去它的尝试；列不下的写「还有 N 个」。 */
function OtherFailures({
	failures,
	onOpen,
}: {
	failures: RunFailure[];
	onOpen: (target: OverviewTarget) => void;
}) {
	const shown = failures.slice(0, MAX_OTHER_FAILURES);
	return (
		<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-t border-danger pt-2.5 text-meta text-ink-subtle">
			<span>{FAILURE_AREA.others(failures.length)}</span>
			<ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 p-0">
				{shown.map((failure) => (
					<li key={`${failure.ref.chainInstanceId}/${failure.ref.nodeId}`}>
						<Button
							variant="link"
							className="text-meta"
							aria-label={untrustedPartsPlain(FAILURE_AREA.viewAttempts(failureLabel(failure)))}
							onClick={() => onOpen(targetOf(failure, "attempts"))}
						>
							<FullNodeName failure={failure} withChain />
						</Button>
					</li>
				))}
			</ul>
			{failures.length > shown.length && <span>{moreLabel(failures.length - shown.length)}</span>}
		</div>
	);
}
