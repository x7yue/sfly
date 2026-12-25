import type { NodeRunView } from "@sfly/schema";
import { ChevronDownIcon, ListFilterIcon, XIcon } from "lucide-react";
import { useId, useState } from "react";
import { NodeName, runNodeName } from "#/components/node-name";
import { StatusDot } from "#/components/status";
import { UntrustedParts } from "#/components/untrusted-text";
import { member } from "#/lib/member-fields";
import { nodeNameParts } from "#/lib/run-names";
import { fixed, type TextPart, untrustedPartsPlain } from "#/lib/untrusted-text";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Truncate } from "@/components/ui/truncate";
import { type ChartGroup, isActive, isFailed } from "./chart-groups";
import { PLATFORM_KEY } from "./monitor-state";
import { chainParts } from "./run-model";

/**
 * 「节点：全部节点 ▾」多选筛选：按链整组勾选、搜索节点、快速选择（执行中、失败、有数据、
 * 全选、清空），可以单独勾选平台自带图表。选中全部时等于不筛选（null）。
 */
export function NodeFilter({
	label,
	groups,
	filter,
	hasData,
	onChange,
}: {
	/** 按钮上写的范围：「全部节点」，或者选中的那个节点（分段，成员写的各自一段）。 */
	label: TextPart[];
	groups: readonly ChartGroup[];
	filter: ReadonlySet<string> | null;
	hasData: (group: ChartGroup) => boolean;
	onChange: (filter: ReadonlySet<string> | null) => void;
}) {
	const [search, setSearch] = useState("");
	const all = [...groups.map((g) => g.key), PLATFORM_KEY];
	const checked = (key: string) => !filter || filter.has(key);
	const current = () => new Set(filter ?? all);
	/** 设置筛选；选中全部时为 null。 */
	const set = (keys: Iterable<string>) => {
		const next = new Set([...keys].filter((k) => all.includes(k)));
		onChange(next.size === all.length ? null : next);
	};
	const toggle = (keys: readonly string[], on: boolean) => {
		const next = current();
		for (const k of keys) {
			if (on) next.add(k);
			else next.delete(k);
		}
		set(next);
	};
	const pick = (match: (g: ChartGroup) => boolean) => set(groups.filter(match).map((g) => g.key));

	const q = search.trim().toLowerCase();
	const visible = groups.filter(
		(g) =>
			!q ||
			runNodeName(g.node).toLowerCase().includes(q) ||
			`${g.entry.package}/${g.entry.node}`.toLowerCase().includes(q),
	);
	const chains = [...new Map(visible.map((g) => [g.chain.id, g.chain])).values()];
	const selectedNodes = filter ? groups.filter((g) => filter.has(g.key)).length : groups.length;

	return (
		<Popover>
			<PopoverTrigger
				data-active={filter ? true : undefined}
				className="inline-flex h-6.5 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-secondary px-2.5 text-meta text-foreground hover:bg-muted data-active:border-primary [&_svg]:size-3.5 [&_svg]:text-muted-foreground"
			>
				<ListFilterIcon aria-hidden />
				<span>
					节点：
					<b className="font-semibold">
						<UntrustedParts parts={label} />
					</b>
				</span>
				<ChevronDownIcon aria-hidden />
			</PopoverTrigger>
			<PopoverContent
				aria-label="按节点筛选图表"
				align="start"
				className="flex w-90 flex-col gap-2 p-2.5"
			>
				<Input
					aria-label="搜索节点 ID 或名称"
					placeholder="搜索节点 ID 或名称"
					value={search}
					onChange={(e) => setSearch(e.target.value)}
				/>
				<div className="flex flex-wrap items-center gap-1 text-caption">
					<span className="mr-1 text-muted-foreground">快速选择</span>
					<Button size="sm" onClick={() => pick(isActive)}>
						执行中
					</Button>
					<Button size="sm" onClick={() => pick(isFailed)}>
						失败
					</Button>
					<Button size="sm" onClick={() => pick(hasData)}>
						有数据
					</Button>
					<Button variant="ghost" size="sm" onClick={() => onChange(null)}>
						全选
					</Button>
					<Button variant="ghost" size="sm" onClick={() => onChange(new Set())}>
						清空
					</Button>
				</div>
				<div className="min-h-0 flex-1 overflow-auto border-y border-border py-1">
					{chains.map((chain) => {
						const members = visible.filter((g) => g.chain.id === chain.id);
						const keys = members.map((g) => g.key);
						const label = chainParts(chain);
						return (
							<fieldset
								key={chain.id}
								aria-label={untrustedPartsPlain(label)}
								className="m-0 min-w-0 border-0 p-0 py-0.5"
							>
								<Row name={label} checked={keys.every(checked)} onChange={(on) => toggle(keys, on)}>
									<b className="font-semibold">
										<UntrustedParts parts={label} />
									</b>
									<span className="ml-auto text-caption text-muted-foreground">
										{members.length} 个节点
									</span>
								</Row>
								{members.map((g) => (
									<Row
										key={g.key}
										name={nodeNameParts(g.node)}
										checked={checked(g.key)}
										onChange={(on) => toggle([g.key], on)}
										indent
									>
										<StatusDot kind={g.status.kind} />
										<NodeName node={g.node} />
										<span className="min-w-0 truncate text-muted-foreground">
											<UntrustedParts
												parts={[
													member("package.name", g.entry.package),
													fixed`/`,
													member("package.node_type", g.entry.node),
												]}
											/>
										</span>
										<span className="ml-auto font-mono text-mono-sm text-muted-foreground">
											{g.entry.charts.length}
										</span>
									</Row>
								))}
							</fieldset>
						);
					})}
					{chains.length === 0 && q && (
						<p className="m-0 px-1.5 py-2 text-meta text-muted-foreground">没有匹配的节点。</p>
					)}
					<Row
						name={[fixed`平台自带图表`]}
						checked={checked(PLATFORM_KEY)}
						onChange={(on) => toggle([PLATFORM_KEY], on)}
					>
						<b className="font-semibold">平台自带图表</b>
						<span className="ml-auto text-caption text-muted-foreground">4 张</span>
					</Row>
				</div>
				<div className="flex items-center gap-2 text-meta">
					<span className="text-muted-foreground">
						{filter ? `已选 ${selectedNodes} 个节点` : "显示全部节点"}
					</span>
					<span className="flex-1" />
					<PopoverClose render={<Button size="sm" />}>完成</PopoverClose>
				</div>
			</PopoverContent>
		</Popover>
	);
}

function Row({
	name,
	checked,
	onChange,
	indent,
	children,
}: {
	/** 勾选框的读屏名称（分段）。 */
	name: TextPart[];
	checked: boolean;
	onChange: (checked: boolean) => void;
	indent?: boolean;
	children: React.ReactNode;
}) {
	const id = useId();
	return (
		// 整行是截断提示的触发器：名称被截断时，悬停或聚焦勾选框就能看到全文，名称自己不再多一个 Tab 停靠点（#343）。
		<Truncate
			render={
				// biome-ignore lint/a11y/noLabelWithoutControl: 控件是 Truncate 的 children 里的 Checkbox（htmlFor 连着），biome 认不出
				<label
					htmlFor={id}
					className="flex cursor-pointer items-center gap-2 rounded-md py-1.25 pr-1.5 text-meta hover:bg-muted"
					style={{ paddingLeft: indent ? 22 : 6 }}
				/>
			}
			label={untrustedPartsPlain(name)}
		>
			<Checkbox
				id={id}
				aria-label={untrustedPartsPlain(name)}
				checked={checked}
				onChange={(e) => onChange(e.target.checked)}
			/>
			{children}
		</Truncate>
	);
}

/**
 * 图表工具栏上「已选中 <节点>」（#810）：选中节点和节点筛选是两套范围。筛选决定图表区显示哪些节点的图表；选中的节点
 * 是底部面板的范围（底部面板写「范围：已选中 …」）。图表区里有它的那一组时那一组高亮、展开；被筛选掉、或这个节点没有
 * 图表时图表区里没有它（`inCharts`），说明照实写。两处用同一个说法「已选中」，筛选按钮仍写筛选的范围。× 取消选中。
 * 名字放不下时截断，悬停、键盘聚焦都能看全文（`Truncate`）；范围的说明在「已选中」上悬停看到，读屏读在名字之后。
 */
export function SelectedNodeChip({
	node,
	inCharts,
	onClear,
}: {
	node: NodeRunView;
	inCharts: boolean;
	onClear: () => void;
}) {
	const hintId = useId();
	const hint = `底部面板只看这个节点；图表照常按左边的节点筛选显示，${
		inCharts ? "这个节点的那一组高亮" : "现在的筛选结果里没有这个节点的图表"
	}`;
	return (
		<span
			data-testid="chart-selected-node"
			aria-describedby={hintId}
			className="inline-flex h-6.5 max-w-80 min-w-0 items-center gap-1 rounded-md border border-border bg-secondary pl-2.5 text-meta text-foreground"
		>
			<span
				data-testid="chart-selected-hint"
				title={hint}
				className="flex-none cursor-help text-muted-foreground"
			>
				已选中
			</span>
			<span id={hintId} className="sr-only">
				{hint}
			</span>
			<span className="flex min-w-0">
				<Truncate parts={nodeNameParts(node)} />
			</span>
			<button
				type="button"
				aria-label={untrustedPartsPlain([fixed`取消选中 `, ...nodeNameParts(node)])}
				onClick={onClear}
				className="grid size-6 flex-none place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
			>
				<XIcon aria-hidden className="size-3" />
			</button>
		</span>
	);
}
