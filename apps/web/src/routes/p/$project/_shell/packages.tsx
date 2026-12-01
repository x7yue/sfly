import { schemaDescription } from "@sfly/orchestration";
import {
	type NodeTypeView,
	type PackageSummary,
	type PackageVersionSummary,
	packagesApi,
} from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { cn } from "cn";
import { BoxIcon } from "lucide-react";
import { Fragment } from "react";
import { z } from "zod";
import { DocPageLink } from "#/components/doc-page-link";
import { EmptyState, ErrorState, QueryView, TableSkeleton } from "#/components/feedback/states";
import { useListNavigation } from "#/components/list-navigation";
import { CodeBlock, Page, PageHeader, Panel, SectionHeading } from "#/components/page";
import { UntrustedText } from "#/components/untrusted-text";
import { apiQuery } from "#/lib/api";
import { MESSAGE, PAGE } from "#/lib/copy";
import { formatBytes, formatDateTime } from "#/lib/format";
import { firstParagraph } from "#/lib/node-description";
import { compareVersions } from "#/lib/package-versions";
import { useProject } from "#/lib/project";
import { untrustedPlain } from "#/lib/untrusted-text";
import {
	ChartsCell,
	declaresNoCharts,
	LabelKeysCell,
	MetricsCell,
} from "#/metrics/MetricDeclarations";
import { Badge } from "@/components/ui/badge";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** 选中的包与版本放在查询参数里，可以直接分享链接；不传时选第一个包的最新版本。 */
const PackagesSearch = z.object({
	name: z.string().optional(),
	version: z.string().optional(),
});

export const Route = createFileRoute("/p/$project/_shell/packages")({
	staticData: { crumb: PAGE.packages },
	validateSearch: PackagesSearch,
	component: PackagesPage,
});

/** 「最新」按版本号比较（故事 39），不是发布时间。 */
const byVersionDesc = (versions: PackageVersionSummary[]) =>
	[...versions].sort((a, b) => compareVersions(b.version, a.version));

function PackagesPage() {
	const project = useProject();
	const packages = useQuery(apiQuery(packagesApi.list, { params: { project } }));
	useListNavigation();
	return (
		<Page>
			<PageHeader title={PAGE.packages} count={packages.data?.packages.length} />
			<QueryView
				query={packages}
				loading={
					<Panel>
						<TableSkeleton columns={4} />
					</Panel>
				}
				errorTitle="无法加载节点包"
				isEmpty={(d) => d.packages.length === 0}
				empty={
					<Panel>
						<EmptyState
							icon={<BoxIcon />}
							title={MESSAGE.noPackages}
							description="用 sfly init 创建节点包目录、写好节点后，在节点包目录里发布。"
						>
							<CodeBlock code="uv run sfly publish" className="mx-auto w-fit" />
							<p className="m-0 mt-4 text-sm">
								<DocPageLink page="quickstart" />
								<span className="mx-2 text-fg-3">·</span>
								<DocPageLink page="publish" />
							</p>
						</EmptyState>
					</Panel>
				}
			>
				{(data) => <PackagesView packages={data.packages} />}
			</QueryView>
		</Page>
	);
}

/** 公共项目里的包（#501）：平台维护的，任何项目都能用。 */
/** 经会话发布的版本（会话令牌上传、人批准之后发布，#496）：链到那个会话。 */
const VIA_SESSION = "经会话发布";
const PUBLIC_HINT = "平台维护的节点包，任何项目都能用，只有平台管理员能发布";

function PackagesView({ packages }: { packages: PackageSummary[] }) {
	const search = Route.useSearch();
	// 本项目发布的在前，公共项目里的单独列在后面（#501）。
	const groups = [
		{ label: "本项目", items: packages.filter((p) => !p.public) },
		{ label: "公共项目", items: packages.filter((p) => p.public) },
	].filter((g) => g.items.length > 0);
	const ordered = groups.flatMap((g) => g.items);
	const selected = ordered.find((p) => p.name === search.name) ?? ordered[0];
	return (
		<div className="grid grid-cols-[clamp(220px,22%,300px)_minmax(0,1fr)] items-start gap-3.5">
			<Panel className="sticky top-5">
				<nav
					aria-label="节点包"
					className="max-h-[calc(100dvh-var(--topbar-height)-2.5rem)] overflow-y-auto overscroll-contain"
				>
					{groups.map((group) => (
						<section key={group.label} aria-label={group.label}>
							{groups.length > 1 && (
								<h3
									className="m-0 border-b border-border-soft px-3 pt-2.5 pb-1.5 text-xs font-medium text-fg-3"
									title={group.label === "公共项目" ? PUBLIC_HINT : undefined}
								>
									{group.label}
								</h3>
							)}
							<ul className="m-0 list-none p-0">
								{group.items.map((pkg) => (
									<li key={pkg.name} data-list-item className="has-[:focus-visible]:bg-raised">
										<PackageListItem pkg={pkg} selected={pkg === selected} />
									</li>
								))}
							</ul>
						</section>
					))}
				</nav>
			</Panel>
			{selected && <PackageDetail pkg={selected} version={search.version} />}
		</div>
	);
}

function PackageListItem({ pkg, selected }: { pkg: PackageSummary; selected: boolean }) {
	const project = useProject();
	const [latest] = byVersionDesc(pkg.versions);
	// 一个场景只锁定一个包的一个版本，各版本的锁定数相加就是锁定这个包的场景数。
	const locked = pkg.versions.reduce((n, v) => n + v.locked_orchestrations, 0);
	return (
		<Link
			to="/p/$project/packages"
			params={{ project }}
			search={{ name: pkg.name }}
			aria-current={selected ? "true" : undefined}
			data-list-primary
			className={cn(
				"block border-b border-border-soft px-3 py-2.5 text-fg-1 no-underline -outline-offset-2",
				selected ? "selected-row hover:bg-selected-bg" : "hover:bg-raised",
			)}
		>
			<span className="flex items-center gap-2">
				<span className="font-mono font-medium">
					<UntrustedText text={pkg.name} />
				</span>
				{latest && (
					<Badge className="ml-auto font-mono">
						<UntrustedText text={latest.version} />
					</Badge>
				)}
			</span>
			<span className="block text-xs text-fg-3">
				{latest?.nodes.length ?? 0} 个节点类型
				{locked > 0 && ` · ${locked} 个场景`}
			</span>
		</Link>
	);
}

function PackageDetail({ pkg, version }: { pkg: PackageSummary; version: string | undefined }) {
	const project = useProject();
	const versions = byVersionDesc(pkg.versions);
	const latest = versions[0];
	const current = versions.find((v) => v.version === version) ?? latest;
	const detail = useQuery({
		...apiQuery(packagesApi.version, {
			params: { project, name: pkg.name, version: current?.version ?? "" },
		}),
		enabled: current !== undefined,
		staleTime: Number.POSITIVE_INFINITY, // 已发布的版本不可变
	});
	if (!current) return null;

	return (
		<Panel aria-label={`${untrustedPlain(pkg.name)} 详情`} className="px-4.5 py-4">
			<div className="flex flex-wrap items-center gap-2.5">
				<h2 className="m-0 font-mono text-base font-semibold">
					<UntrustedText text={pkg.name} />
				</h2>
				<Badge className="font-mono">
					<UntrustedText text={current.version} />
					{current === latest && " 最新"}
				</Badge>
				{pkg.public && (
					<Tooltip>
						<TooltipTrigger render={<Badge>公共项目</Badge>} />
						<TooltipContent>{PUBLIC_HINT}</TooltipContent>
					</Tooltip>
				)}
				<span className="text-xs text-fg-3">
					发布于 {formatDateTime(current.published_at)} · {formatBytes(current.size)} ·{" "}
					{lockedText(current.locked_orchestrations)}
					{current.published_session_id !== null && (
						<>
							{" · "}
							{/* 会话令牌上传、人批准之后发布的（#496）：链到那个会话。公共项目的包可能是别的项目的会话发布的，
							会话页按会话所在的项目跳过去（InProject）。 */}
							<Link
								to="/p/$project/sessions/$id"
								params={{ project, id: current.published_session_id }}
								className="text-fg-2 underline-offset-2 hover:underline"
							>
								{VIA_SESSION}
							</Link>
						</>
					)}
				</span>
			</div>
			<dl className="mt-2 mb-0 grid grid-cols-[64px_1fr] gap-x-3 text-xs">
				<dt className="text-fg-3">sha256</dt>
				<dd className="m-0 font-mono break-all text-fg-2">{current.sha256}</dd>
			</dl>

			<SectionHeading>节点类型</SectionHeading>
			{detail.data ? (
				<NodeTypeTable nodes={detail.data.metadata.nodes} />
			) : detail.isError ? (
				<ErrorState
					title="无法加载节点类型"
					error={detail.error}
					onRetry={() => detail.refetch()}
					className="my-4"
				/>
			) : (
				<TableSkeleton columns={5} rows={Math.max(1, current.nodes.length)} />
			)}

			<SectionHeading>版本</SectionHeading>
			<Table aria-label="版本">
				<TableHeader>
					<TableRow>
						<TableHead width="fit">版本</TableHead>
						<TableHead width="fit">发布时间</TableHead>
						<TableHead width="fit">sha256</TableHead>
						<TableHead width="grow">场景锁定</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{versions.map((v) => (
						<TableRow key={v.version} data-state={v === current ? "selected" : undefined}>
							<TableCell width="fit" className="font-mono">
								<Link
									to="/p/$project/packages"
									params={{ project }}
									search={{ name: pkg.name, version: v.version }}
									aria-current={v === current ? "true" : undefined}
									className="text-fg-1 underline-offset-2 hover:underline"
								>
									<UntrustedText text={v.version} />
								</Link>
							</TableCell>
							<TableCell width="fit" className="font-mono text-xs text-fg-2">
								{formatDateTime(v.published_at)}
							</TableCell>
							<TableCell width="fit" className="font-mono text-xs text-fg-3" title={v.sha256}>
								{v.sha256.slice(0, 12)}…
							</TableCell>
							<TableCell width="grow" className="text-xs text-fg-2">
								{lockedText(v.locked_orchestrations)}
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
		</Panel>
	);
}

/** 多少个场景锁定了这个版本（各场景最新版本里锁定的节点包版本，#814）；和 Agent 的「用到它」是两个不同的数。 */
const lockedText = (n: number) => (n > 0 ? `${n} 个场景锁定了这个版本` : "没有场景锁定这个版本");

/** 输入或输出的键，按 schema 里的 order（函数参数顺序）排列；必填的输入带 *。 */
function ioKeys(
	schema: NodeTypeView["inputs"],
): { key: string; required: boolean; description: string | undefined }[] {
	const keys = schema.order ?? Object.keys(schema.properties);
	const required = new Set(schema.required ?? []);
	return keys.map((key) => ({
		key,
		required: required.has(key),
		description: schemaDescription(schema.properties[key]),
	}));
}

/** 有说明的名字：悬停或键盘聚焦显示说明（只有 `title` 的话键盘和触屏拿不到）；没有说明的名字就是文字。 */
function IoName({ name, description }: { name: string; description: string | undefined }) {
	if (description === undefined) return <UntrustedText text={name} />;
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<span
						// biome-ignore lint/a11y/noNoninteractiveTabindex: 说明只在悬停或聚焦时出现，键盘用户要能 Tab 到名字上
						tabIndex={0}
						className="cursor-help underline decoration-fg-3 decoration-dotted underline-offset-2"
					/>
				}
			>
				<UntrustedText text={name} />
			</TooltipTrigger>
			<TooltipContent className="max-w-md whitespace-pre-line wrap-anywhere">
				<UntrustedText text={description} mode="text" />
			</TooltipContent>
		</Tooltip>
	);
}

/** 「·」跟在前一项后面、与它同属一个 `nowrap` 单元：换行只发生在单元之间，「·」不会落在行首。 */
function IoList({ schema }: { schema: NodeTypeView["inputs"] }) {
	const keys = ioKeys(schema);
	if (keys.length === 0) return <span className="text-fg-3">—</span>;
	return (
		<span className="font-mono text-xs text-fg-2">
			{keys.map(({ key, required, description }, i) => (
				<Fragment key={key}>
					{i > 0 && " "}
					<span className="whitespace-nowrap">
						<IoName name={key} description={description} />
						{required && (
							<span className="text-fg-2" title="必填">
								*
							</span>
						)}
						{i < keys.length - 1 && " ·"}
					</span>
				</Fragment>
			))}
		</span>
	);
}

function NodeTypeTable({ nodes }: { nodes: NodeTypeView[] }) {
	return (
		<>
			{nodes.some(declaresNoCharts) && (
				<p className="m-0 mb-1 text-xs text-fg-3">
					「—」表示没有声明；没有声明图表的节点类型，运行监控里只显示平台自带图表。
				</p>
			)}
			<Table aria-label="节点类型">
				<TableHeader>
					<TableRow>
						<TableHead width="fit">节点类型</TableHead>
						<TableHead>输入</TableHead>
						<TableHead>输出</TableHead>
						<TableHead>声明的指标</TableHead>
						<TableHead>标签键</TableHead>
						<TableHead>图表</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{nodes.map((node) => {
						const summary = firstParagraph(node.description);
						return (
							<TableRow key={node.name}>
								<TableCell width="fit">
									<span className="font-mono">
										<UntrustedText text={node.name} />
									</span>
									<div className="text-xs text-fg-3">
										<UntrustedText text={node.title} />
									</div>
									{summary && (
										<p className="m-0 mt-1 w-72 whitespace-normal text-xs text-fg-2">
											<UntrustedText text={summary} />
										</p>
									)}
								</TableCell>
								<TableCell>
									<IoList schema={node.inputs} />
								</TableCell>
								<TableCell>
									<IoList schema={node.outputs} />
								</TableCell>
								<TableCell>
									<MetricsCell info={node} />
								</TableCell>
								<TableCell>
									<LabelKeysCell info={node} />
								</TableCell>
								<TableCell>
									<ChartsCell info={node} />
								</TableCell>
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
		</>
	);
}
