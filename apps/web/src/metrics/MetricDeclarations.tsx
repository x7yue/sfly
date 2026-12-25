import { isLabeled, type MetricDeclaration, type NodeTypeView } from "@sfly/schema";
import { UntrustedText } from "#/components/untrusted-text";
import { FocusQuota, FocusToggle } from "#/focus/FocusToggle";
import type { FocusItems } from "#/focus/use-focus-items";
import { CHART_TYPE_LABEL, FOCUS, MESSAGE, TERM } from "#/lib/copy";
import { untrustedPlain } from "#/lib/untrusted-text";
import { Badge } from "@/components/ui/badge";

/**
 * 节点类型声明的指标与图表（#43）：节点包管理页的「指标与图表」一列（#815），检查器的「说明与指标」。
 * 图表含控制面为没被任何图表引用的指标生成的默认图表（`default: true`），随锁定的节点包版本走。
 */

/** 节点类型里与指标有关的部分；早于指标功能的节点包没有这些字段。 */
export type NodeMetricsInfo = Partial<Pick<NodeTypeView, "metrics" | "charts" | "primary_metric">>;

const KIND_LABEL: Record<MetricDeclaration["kind"], string> = {
	gauge: "瞬时值",
	counter: "累计值",
};

/** `title` 提示里的文字：指标的名称和说明是节点包写的，先写出看不见的字符。 */
const metricTitle = (m: MetricDeclaration) =>
	`${untrustedPlain(m.name)}（${KIND_LABEL[m.kind]}）${m.description ? `：${untrustedPlain(m.description)}` : ""}`;

const metricsOf = (info: NodeMetricsInfo) => (Array.isArray(info.metrics) ? info.metrics : []);
const chartsOf = (info: NodeMetricsInfo) => (Array.isArray(info.charts) ? info.charts : []);

/**
 * 节点包管理页的「指标与图表」一列（#815，原来是「声明的指标」「标签键」「图表」三列）：一行指标名与单位，带标签的指标
 * 一行标签键，再是图表数、主指标和各图表标题。都没有声明时整格只写一次「没有声明指标」（控制面为没画进图表的指标生成默认图表，
 * 所以声明了指标就一定有图表）。
 */
export function MetricsAndChartsCell({ info }: { info: NodeMetricsInfo }) {
	const metrics = metricsOf(info);
	const charts = chartsOf(info);
	if (metrics.length === 0 && charts.length === 0) {
		return <span className="text-meta whitespace-nowrap text-muted-foreground">没有声明指标</span>;
	}
	return (
		<div className="flex flex-col gap-1">
			{metrics.length > 0 && <MetricNames metrics={metrics} />}
			<LabelKeys info={info} />
			{charts.length > 0 && <ChartsSummary info={info} />}
		</div>
	);
}

/** 指标名与单位，悬停看种类与说明。 */
function MetricNames({ metrics }: { metrics: MetricDeclaration[] }) {
	return (
		<span className="font-mono text-mono text-ink-subtle">
			{metrics.map((m, i) => (
				<span key={m.name}>
					{i > 0 && " · "}
					<span title={metricTitle(m)}>
						<UntrustedText text={m.name} />
						{m.unit && (
							<span className="text-muted-foreground">
								{" "}
								<UntrustedText text={m.unit} />
							</span>
						)}
					</span>
				</span>
			))}
		</span>
	);
}

/** 带标签的指标每个一行，列出它的标签键（按声明顺序）；没有带标签的指标时不画。 */
function LabelKeys({ info }: { info: NodeMetricsInfo }) {
	const labeled = metricsOf(info).filter(isLabeled);
	if (labeled.length === 0) return null;
	return (
		<ul aria-label="标签键" className="m-0 list-none p-0 font-mono text-mono text-ink-subtle">
			{labeled.map((m) => (
				<li key={m.name}>
					<span className="font-sans text-muted-foreground">标签键 </span>
					<UntrustedText text={m.name} />
					<span className="text-muted-foreground">：</span>
					{m.labels && <UntrustedText text={m.labels.join(" · ")} />}
				</li>
			))}
		</ul>
	);
}

/** 图表数与主指标，下一行是各图表标题（默认生成的标出「默认」）。 */
function ChartsSummary({ info }: { info: NodeMetricsInfo }) {
	const charts = chartsOf(info);
	return (
		<div className="text-meta">
			<div className="text-ink-subtle">
				{charts.length} 张图表
				{info.primary_metric && (
					<>
						{" · 主指标 "}
						<span className="font-mono">
							<UntrustedText text={info.primary_metric} />
						</span>
					</>
				)}
			</div>
			<div className="text-muted-foreground">
				{charts.map((c, i) => (
					<span
						key={c.title}
						title={`${CHART_TYPE_LABEL[c.type]}：${untrustedPlain(c.metrics.join("、"))}`}
					>
						{i > 0 && " · "}
						<UntrustedText text={c.title} />
						{c.default && " 默认"}
					</span>
				))}
			</div>
		</div>
	);
}

/** 检查器里每张图表上的「关注」开关：本场景的关注项（含名额），和这个节点的图表现在能不能设为关注项。 */
export interface ChartFocus {
	focus: FocusItems;
	nodeId: string;
	/** 节点已经保存进场景版本、节点类型和节点包版本没变：服务端按已保存的版本检查新加的关注项。 */
	saved: boolean;
}

/**
 * 检查器「说明与指标」里的「声明的指标与图表」；info 为 undefined 表示还在加载，null 表示找不到节点类型。
 * 传了 `focus` 时每张图表带「关注」开关，图表上面写本场景的名额。
 */
export function MetricDeclarations({
	info,
	focus,
}: {
	info: NodeMetricsInfo | null | undefined;
	focus?: ChartFocus;
}) {
	if (info === undefined) {
		return <p className="m-0 text-meta text-muted-foreground">{MESSAGE.loading}</p>;
	}
	if (info === null) {
		return (
			<p className="m-0 text-meta text-muted-foreground">
				找不到这个节点类型，无法显示它声明的指标。
			</p>
		);
	}
	const metrics = metricsOf(info);
	const charts = chartsOf(info);
	if (metrics.length === 0 && charts.length === 0) {
		return (
			<p className="m-0 text-meta text-muted-foreground">
				这个节点类型没有声明指标，运行时只显示平台自带图表。
			</p>
		);
	}
	return (
		<>
			<ul aria-label="声明的指标" className="m-0 flex list-none flex-col gap-1.5 p-0">
				{metrics.map((m) => (
					<li key={m.name} className="text-meta">
						<div className="flex items-center gap-1.5">
							<span className="font-mono text-mono">
								<UntrustedText text={m.name} />
							</span>
							{m.unit && (
								<span className="text-muted-foreground">
									<UntrustedText text={m.unit} />
								</span>
							)}
							<span className="text-muted-foreground">· {KIND_LABEL[m.kind]}</span>
							{m.name === info.primary_metric && <Badge className="ml-auto">主指标</Badge>}
						</div>
						{m.description && (
							<div className="text-muted-foreground">
								<UntrustedText text={m.description} />
							</div>
						)}
					</li>
				))}
			</ul>
			<h4 className="mt-3 mb-1.5 text-caption font-medium text-ink-subtle">
				图表 {charts.length} 张
			</h4>
			{focus && <FocusQuota focus={focus.focus} saved={focus.saved} />}
			<ul aria-label={TERM.chart} className="m-0 flex list-none flex-col gap-1 p-0">
				{charts.map((c) => (
					<li key={c.title} className="flex items-center gap-1.5 text-meta">
						<span className="min-w-0 truncate">
							<UntrustedText text={c.title} />
						</span>
						<span className="flex-none text-muted-foreground">{CHART_TYPE_LABEL[c.type]}</span>
						<span className="min-w-0 truncate font-mono text-muted-foreground">
							<UntrustedText text={c.metrics.join(" · ")} />
						</span>
						<span className="ml-auto flex flex-none items-center gap-1.5">
							{c.default && <Badge title="没被任何图表引用的指标，由平台生成默认图表">默认</Badge>}
							{focus && (
								<FocusToggle
									focus={focus.focus}
									nodeId={focus.nodeId}
									chart={c.title}
									chartType={c.type}
									enabled={focus.saved}
								/>
							)}
						</span>
					</li>
				))}
			</ul>
			<p className="m-0 mt-2.5 text-meta text-muted-foreground">
				图表定义来自节点包元信息，随锁定的版本走；场景里不需要配置。
				{focus && FOCUS.notVersioned}
			</p>
		</>
	);
}
