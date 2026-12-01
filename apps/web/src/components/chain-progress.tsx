import { cn } from "cn";
import { Fragment } from "react";
import { nodeStatusView, STATUS } from "#/components/status";
import { skippedCountLabel } from "#/lib/copy";
import { nodeStatusDisplay } from "#/lib/node-status";
import { chainNameParts, subflowNameParts } from "#/lib/run-names";
import { fixed, type TextPart, untrusted, untrustedPartsPlain } from "#/lib/untrusted-text";
import { Truncate } from "@/components/ui/truncate";

/**
 * 各链进度条（原型 chainBars / chainBarsOne）：每个节点一段竖向短段，读屏读出「主链 2/3」。
 * 运行记录（卡片与表格）、运行抽屉共用；控制台和运行监控的概览画的是线路（components/run-lines）。
 */

/** 已完成的节点数（哪些状态算已完成见 lib/node-status；被跳过的不算，见 {@link chainSkippedText}）。 */
export const doneCount = (nodes: readonly { status: string }[]) =>
	nodes.filter((n) => nodeStatusDisplay(n.status)?.done).length;

/** 「2/3」：已完成的节点数 / 节点数，各链进度条与线路的计数和读屏名称都用它。 */
export const chainProgressText = (nodes: readonly { status: string }[]) =>
	`${doneCount(nodes)}/${nodes.length}`;

/** 「跳过 2」：被跳过的节点单独计数，没有被跳过的节点时为 null。 */
export function chainSkippedText(nodes: readonly { status: string }[]): string | null {
	const skipped = nodes.filter((n) => n.status === "skipped").length;
	return skipped === 0 ? null : skippedCountLabel(skipped);
}

/**
 * 一条链的计数：「1/3」，有被跳过的节点时后面接「· 跳过 2」（被跳过的不算已完成）。运行记录的卡片、运行抽屉的各链进度用它；
 * 线路（`run-lines`）里计数和「跳过 N」叠成两行，另写。
 */
export function ChainProgressCount({
	nodes,
	className,
}: {
	nodes: readonly { status: string }[];
	className?: string;
}) {
	const skipped = chainSkippedText(nodes);
	return (
		<span className={cn("text-2xs text-fg-3", className)}>
			<span className="font-mono">{chainProgressText(nodes)}</span>
			{skipped && <span data-skipped-count> · {skipped}</span>}
		</span>
	);
}

/**
 * 一条链的进度条、线路缩略的读屏名称与提示：「主链 1/4」，有被跳过的节点时接上「，跳过 2」。
 * 链名里的子流程名称是成员写的一段（{@link listChainLabel}）；放进属性时过 `untrustedPartsPlain`。
 */
export function chainProgressName(
	label: readonly TextPart[],
	nodes: readonly { status: string }[],
): TextPart[] {
	const skipped = chainSkippedText(nodes);
	return [
		...label,
		fixed` `,
		untrusted(chainProgressText(nodes)),
		...(skipped ? [fixed`，`, untrusted(skipped)] : []),
	];
}

const SHAPE = { tall: "h-3 w-1.5", short: "h-2 w-1.5" };

/** 一条链的进度条；label 是链的名称（{@link listChainLabel}，分段）。 */
export function ChainBar({
	label,
	nodes,
}: {
	label: readonly TextPart[];
	nodes: readonly { node_id: string; status: string }[];
}) {
	// 链名里有子流程的名称（成员写的）：只用在属性里，各段分别写成纯文字。
	const text = untrustedPartsPlain(chainProgressName(label, nodes));
	return (
		<span
			role="img"
			aria-label={text}
			title={text}
			data-viz
			className="inline-flex flex-none items-center gap-0.5"
		>
			{nodes.map((node) => {
				const { area } = STATUS[nodeStatusView(node.status).kind];
				return (
					<b
						key={node.node_id}
						className={cn(
							"flex-none rounded-[2px]",
							area.tall ? SHAPE.tall : SHAPE.short,
							area.box,
						)}
					/>
				);
			})}
		</span>
	);
}

export interface ChainProgressData {
	id: string;
	chain_id: string;
	subflow: boolean;
	/** 子流程名称（运行列表、控制台统计从运行绑定的版本里补上）；主链没有。 */
	subflow_name?: string | undefined;
	nodes: readonly { node_id: string; status: string }[];
}

/** 运行列表、控制台里的链实例（或失败的链）的名称：「主链」或「子流程 <子流程名称>」。 */
export const listChainLabel = (chain: { subflow_name?: string | undefined }): TextPart[] =>
	chainNameParts(chain.subflow_name ?? null);

/**
 * 各链一行进度条；给出 max 时最多画这么多条，其余只计数（保证表格行高一致）。画不止一行时每行前面写链的名字（「主链」、子流程名称，
 * #812）：不然两行方块看起来像一行折了行；只有主链一行时不写。
 */
export function ChainBars({ chains, max }: { chains: readonly ChainProgressData[]; max?: number }) {
	const shown = chains.filter((c) => c.nodes.length > 0);
	const visible = max === undefined ? shown : shown.slice(0, max);
	const rest = shown.length - visible.length;
	const labelled = visible.length > 1;
	return (
		<span className="flex items-center gap-2">
			<span
				className={cn(
					"gap-x-1.5 gap-y-0.75",
					labelled ? "grid grid-cols-[auto_auto] items-center" : "flex flex-col",
				)}
			>
				{visible.map((chain) => {
					const label = listChainLabel(chain);
					return labelled ? (
						<Fragment key={chain.id}>
							<span data-chain-label className="flex max-w-32 min-w-0">
								<Truncate className="text-2xs text-fg-3" parts={chainRowLabel(chain)} />
							</span>
							<ChainBar label={label} nodes={chain.nodes} />
						</Fragment>
					) : (
						<ChainBar key={chain.id} label={label} nodes={chain.nodes} />
					);
				})}
			</span>
			{rest > 0 && <span className="text-xs text-fg-3">+{rest} 条子流程</span>}
		</span>
	);
}

/** 进度条前面的链名：主链写「主链」，子流程只写子流程名称（这一列都是链，不再写「子流程」三个字）。 */
const chainRowLabel = (chain: ChainProgressData): TextPart[] =>
	chain.subflow ? subflowNameParts(chain.subflow_name ?? "") : [fixed`主链`];
