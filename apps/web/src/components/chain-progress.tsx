import { nodeStatusView, STATUS } from "#/components/status";
import { cn } from "#/lib/cn";
import { skippedCountLabel } from "#/lib/copy";
import { nodeStatusDisplay } from "#/lib/node-status";
import { fixed, type TextPart, untrusted, untrustedPartsPlain } from "#/lib/untrusted-text";

/**
 * 各链进度条：每个节点一段竖向短段，读屏读出「主链 2/3」。
 * 运行抽屉的各链进度用（运行监控的概览画的是线路，components/run-lines）。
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
		<span className={cn("text-caption text-muted-foreground", className)}>
			<span className="font-mono">{chainProgressText(nodes)}</span>
			{skipped && <span data-skipped-count> · {skipped}</span>}
		</span>
	);
}

/**
 * 一条链的进度条、线路缩略的读屏名称与提示：「主链 1/4」，有被跳过的节点时接上「，跳过 2」。
 * 链名里的子流程名称是成员写的一段；放进属性时过 `untrustedPartsPlain`。
 */
function chainProgressName(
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

/** 一条链的进度条；label 是链的名称（分段）。 */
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
							"flex-none rounded-sm",
							area.tall ? SHAPE.tall : SHAPE.short,
							area.box,
						)}
					/>
				);
			})}
		</span>
	);
}
