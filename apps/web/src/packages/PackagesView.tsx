import { schemaDescription } from "@sfly/orchestration";
import type { NodeTypeView, PackageSummary, PackageVersionView } from "@sfly/schema";
import { Link } from "@tanstack/react-router";
import { Fragment, type RefObject } from "react";
import { DocPageLink } from "#/components/doc-page-link";
import { EmptyState, ErrorState, TableSkeleton } from "#/components/feedback/states";
import { Page, PageHeader, Panel } from "#/components/page";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { PAGE } from "#/lib/copy";
import { firstParagraph } from "#/lib/node-description";
import { untrustedPlain } from "#/lib/untrusted-text";
import { MetricsAndChartsCell } from "#/metrics/MetricDeclarations";
import {
	PACKAGES_EMPTY,
	PACKAGES_IMPORT,
	type PackageReference,
	type PackageRow,
	type PackageTabId,
	packageHeaderSubtitle,
	packageOverview,
	packageRefCount,
	packageRows,
	packageTabs,
	selectPackage,
	versionRows,
} from "#/packages/packages-model";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { PackageIcon, UploadIcon } from "@/components/ui/icon";
import { KindChip, VersionTag } from "@/components/ui/small-parts";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** 公共项目里的包（#501）：平台维护的，任何项目都能用。 */
const PUBLIC_HINT = "平台维护的节点包，任何项目都能用，只有平台管理员能发布";

export interface PackagesViewProps {
	project: string;
	now: Date;
	/** undefined 是加载中；有错时看 error。 */
	packages?: readonly PackageSummary[] | undefined;
	error?: unknown;
	onRetry?: () => void;
	/** 地址栏里的 name / version / tab。 */
	selectedName?: string | undefined;
	selectedVersion?: string | undefined;
	tab: PackageTabId;
	onTabChange: (tab: PackageTabId) => void;
	onSelectPackage: (name: string) => void;
	onSelectVersion: (version: string) => void;
	/** 当前版本（选中版本或最新版本）的完整内容：节点类型表用。 */
	versionView?: PackageVersionView | undefined;
	versionError?: unknown;
	onRetryVersion?: () => void;
	/** 场景引用：undefined 是还在取场景的最新版本。 */
	refs?: readonly PackageReference[] | undefined;
	refsError?: unknown;
	onRetryRefs?: () => void;
	/** 页头唯一 accent 主按钮「导入节点包」。 */
	onImport: () => void;
	importButtonRef?: RefObject<HTMLButtonElement | null>;
}

/**
 * 04-F 节点包管理：页头（唯一 accent 主按钮「导入节点包」）+ 节点包表（选中行 selection + 左侧 2px accent 竖条）
 * + 详情面板三 tab（概览 / 版本 / 引用）。数据请求在路由里，这里只摆布 model 算好的东西。
 */
export function PackagesView({
	project,
	now,
	packages,
	error,
	onRetry,
	selectedName,
	selectedVersion,
	tab,
	onTabChange,
	onSelectPackage,
	onSelectVersion,
	versionView,
	versionError,
	onRetryVersion,
	refs,
	refsError,
	onRetryRefs,
	onImport,
	importButtonRef,
}: PackagesViewProps) {
	const hasData = packages !== undefined;
	const rows = hasData ? packageRows(packages, now) : [];
	const selected = selectPackage(rows, selectedName);
	const selectedPkg = selected ? packages?.find((p) => p.name === selected.name) : undefined;
	return (
		<Page>
			<PageHeader
				title={PAGE.packages}
				description={
					hasData ? <UntrustedParts parts={packageHeaderSubtitle(project, packages)} /> : undefined
				}
				actions={
					<Button ref={importButtonRef} variant="primary" onClick={onImport}>
						<UploadIcon />
						导入节点包
					</Button>
				}
			/>
			{error !== undefined ? (
				<Panel>
					<ErrorState title="无法加载节点包" error={error} onRetry={onRetry} />
				</Panel>
			) : !hasData ? (
				<Panel>
					<TableSkeleton columns={5} />
				</Panel>
			) : rows.length === 0 ? (
				<Panel>
					<EmptyState
						icon={<PackageIcon />}
						title={PACKAGES_EMPTY.title}
						description={PACKAGES_EMPTY.description}
					>
						<CodeBlock code="uv run sfly publish" className="mx-auto w-fit" />
						<p className="m-0 mt-4 text-body">
							<DocPageLink page="quickstart" />
							<span className="mx-2 text-muted-foreground">·</span>
							<DocPageLink page="publish" />
						</p>
					</EmptyState>
				</Panel>
			) : (
				<div className="flex flex-col gap-5">
					<PackageTable
						project={project}
						rows={rows}
						selected={selected}
						tab={tab}
						onSelectPackage={onSelectPackage}
					/>
					{selectedPkg && selected && (
						<PackageDetailPanel
							project={project}
							now={now}
							pkg={selectedPkg}
							row={selected}
							selectedVersion={selectedVersion}
							tab={tab}
							onTabChange={onTabChange}
							onSelectVersion={onSelectVersion}
							versionView={versionView}
							versionError={versionError}
							onRetryVersion={onRetryVersion}
							refs={refs}
							refsError={refsError}
							onRetryRefs={onRetryRefs}
						/>
					)}
				</div>
			)}
		</Page>
	);
}

function PackageTable({
	project,
	rows,
	selected,
	tab,
	onSelectPackage,
}: {
	project: string;
	rows: readonly PackageRow[];
	selected: PackageRow | undefined;
	tab: PackageTabId;
	onSelectPackage: (name: string) => void;
}) {
	return (
		<Panel data-slot="package-table">
			<Table aria-label="节点包表">
				<TableHeader>
					<TableRow>
						<TableHead width="grow">包名</TableHead>
						<TableHead width="fit">来源</TableHead>
						<TableHead width="fit">引用数</TableHead>
						<TableHead width="fit">最近更新</TableHead>
						<TableHead width="fit">操作</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{rows.map((row) => {
						const isSelected = selected?.name === row.name;
						return (
							<TableRow
								key={row.name}
								data-slot="package-row"
								data-package={row.name}
								data-list-item
								data-state={isSelected ? "selected" : undefined}
								onClick={(event) => {
									if ((event.target as HTMLElement).closest("a")) return;
									onSelectPackage(row.name);
								}}
							>
								<TableCell width="grow">
									<Link
										to="/p/$project/packages"
										params={{ project }}
										search={{ name: row.name, tab }}
										data-list-primary
										aria-current={isSelected ? "true" : undefined}
										className="inline-flex items-baseline gap-1.5 text-foreground no-underline -outline-offset-2"
									>
										<span className="font-mono text-mono font-medium">
											<UntrustedText text={row.name} />
										</span>
										<span className="font-mono text-mono-sm text-muted-foreground">
											v<UntrustedText text={row.version} />
										</span>
									</Link>
								</TableCell>
								<TableCell width="fit">
									{row.public ? (
										<Tooltip>
											<TooltipTrigger render={<KindChip selected={isSelected} />}>
												{row.sourceLabel}
											</TooltipTrigger>
											<TooltipContent>{PUBLIC_HINT}</TooltipContent>
										</Tooltip>
									) : (
										<KindChip selected={isSelected}>{row.sourceLabel}</KindChip>
									)}
								</TableCell>
								<TableCell width="fit">
									<span className="font-mono text-mono text-foreground tabular-nums">
										{row.refs}
									</span>
								</TableCell>
								<TableCell width="fit">
									<span className="font-mono text-mono text-muted-foreground tabular-nums">
										{row.updatedAt}
									</span>
								</TableCell>
								<TableCell width="fit">
									<Link
										to="/p/$project/packages"
										params={{ project }}
										search={{ name: row.name, tab }}
										className="text-body text-primary no-underline hover:underline"
									>
										查看
									</Link>
								</TableCell>
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
		</Panel>
	);
}

function PackageDetailPanel({
	project,
	now,
	pkg,
	row,
	selectedVersion,
	tab,
	onTabChange,
	onSelectVersion,
	versionView,
	versionError,
	onRetryVersion,
	refs,
	refsError,
	onRetryRefs,
}: {
	project: string;
	now: Date;
	pkg: PackageSummary;
	row: PackageRow;
	selectedVersion: string | undefined;
	tab: PackageTabId;
	onTabChange: (tab: PackageTabId) => void;
	onSelectVersion: (version: string) => void;
	versionView: PackageVersionView | undefined;
	versionError: unknown;
	onRetryVersion: (() => void) | undefined;
	refs: readonly PackageReference[] | undefined;
	refsError: unknown;
	onRetryRefs: (() => void) | undefined;
}) {
	const tabs = packageTabs(pkg);
	const versions = versionRows(pkg, selectedVersion, now);
	const current = versions.find((v) => v.isCurrent) ?? versions[0];
	const currentSummary = pkg.versions.find((v) => v.version === current?.version);
	return (
		<Panel
			aria-label={`${untrustedPlain(pkg.name)} 详情`}
			data-slot="package-detail"
			className="px-4.5 pt-4 pb-3"
		>
			<Tabs
				value={tab}
				onValueChange={(value) => {
					if (value === "overview" || value === "versions" || value === "refs") {
						onTabChange(value);
					}
				}}
			>
				<TabsList aria-label="详情">
					{tabs.map((t) => (
						<TabsTrigger key={t.id} value={t.id}>
							{t.label}
							{t.count !== undefined && (
								<span className="font-mono text-caption text-muted-foreground">{t.count}</span>
							)}
						</TabsTrigger>
					))}
				</TabsList>
				<TabsContent value="overview" className="pt-4">
					<OverviewTab
						pkg={pkg}
						row={row}
						current={current}
						currentSummary={currentSummary}
						now={now}
						versionView={versionView}
						versionError={versionError}
						onRetryVersion={onRetryVersion}
					/>
				</TabsContent>
				<TabsContent value="versions" className="pt-2">
					<VersionsTab
						project={project}
						pkg={pkg}
						tab={tab}
						versions={versions}
						onSelectVersion={onSelectVersion}
					/>
				</TabsContent>
				<TabsContent value="refs" className="pt-4">
					<RefsTab
						project={project}
						pkg={pkg}
						refs={refs}
						refsError={refsError}
						onRetryRefs={onRetryRefs}
					/>
				</TabsContent>
			</Tabs>
		</Panel>
	);
}

function OverviewTab({
	pkg,
	row,
	current,
	currentSummary,
	now,
	versionView,
	versionError,
	onRetryVersion,
}: {
	pkg: PackageSummary;
	row: PackageRow;
	current: ReturnType<typeof versionRows>[number] | undefined;
	currentSummary: PackageSummary["versions"][number] | undefined;
	now: Date;
	versionView: PackageVersionView | undefined;
	versionError: unknown;
	onRetryVersion: (() => void) | undefined;
}) {
	const kv = packageOverview(pkg, currentSummary, now);
	const nodes: NodeTypeView[] = versionView?.metadata.nodes ?? [];
	return (
		<div>
			<div className="flex flex-wrap items-center gap-2.5">
				<span
					aria-hidden="true"
					className="grid size-9 flex-none place-items-center rounded-md border border-border bg-muted text-muted-foreground [&_svg]:size-4"
				>
					<PackageIcon />
				</span>
				<h2 className="m-0 font-mono text-lead">
					<UntrustedText text={pkg.name} />
				</h2>
				{row.public ? (
					<Tooltip>
						<TooltipTrigger render={<KindChip selected />}>{row.sourceLabel}</TooltipTrigger>
						<TooltipContent>{PUBLIC_HINT}</TooltipContent>
					</Tooltip>
				) : (
					<KindChip selected>{row.sourceLabel}</KindChip>
				)}
				{current && (
					<span className="ml-auto font-mono text-mono text-ink-subtle">
						v<UntrustedText text={current.version} />
					</span>
				)}
			</div>
			<dl className="mt-4 mb-0 grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-meta">
				{kv.map((item) => (
					<Fragment key={item.label}>
						<dt className="text-muted-foreground">{item.label}</dt>
						<dd
							className="m-0 font-mono text-mono text-ink-subtle wrap-anywhere"
							title={item.title}
						>
							<UntrustedParts parts={item.value} />
						</dd>
					</Fragment>
				))}
			</dl>

			<h3 className="mt-5 mb-2 flex items-center gap-2 text-caption font-medium text-muted-foreground after:h-px after:flex-1 after:bg-border">
				节点类型
			</h3>
			{versionView ? (
				<NodeTypeTable nodes={nodes} />
			) : versionError !== undefined ? (
				<ErrorState
					title="无法加载节点类型"
					error={versionError}
					onRetry={onRetryVersion}
					className="my-4"
				/>
			) : (
				<TableSkeleton columns={4} rows={Math.max(1, currentSummary?.nodes.length ?? 1)} />
			)}
		</div>
	);
}

function VersionsTab({
	project,
	pkg,
	tab,
	versions,
	onSelectVersion,
}: {
	project: string;
	pkg: PackageSummary;
	tab: PackageTabId;
	versions: ReturnType<typeof versionRows>;
	onSelectVersion: (version: string) => void;
}) {
	return (
		<Table aria-label="版本" className="mt-2">
			<TableHeader>
				<TableRow>
					<TableHead width="fit">版本</TableHead>
					<TableHead width="fit">发布时间</TableHead>
					<TableHead width="fit">大小</TableHead>
					<TableHead width="fit">sha256</TableHead>
					<TableHead width="grow">场景锁定</TableHead>
					<TableHead width="fit">操作</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{versions.map((v) => (
					<TableRow key={v.version} data-state={v.isCurrent ? "selected" : undefined}>
						<TableCell width="fit">
							<span className="inline-flex items-center gap-1.5">
								<Link
									to="/p/$project/packages"
									params={{ project }}
									search={{ name: pkg.name, version: v.version, tab }}
									aria-current={v.isCurrent ? "true" : undefined}
									className="font-mono text-mono text-foreground underline-offset-2 hover:underline"
								>
									<UntrustedText text={v.version} />
								</Link>
								{v.isCurrent && <VersionTag state="draft">当前</VersionTag>}
								{v.isLatest && <VersionTag state="published">最新</VersionTag>}
							</span>
						</TableCell>
						<TableCell width="fit">
							<span className="font-mono text-mono text-ink-subtle tabular-nums">
								{v.publishedAt}
							</span>
						</TableCell>
						<TableCell width="fit">
							<span className="font-mono text-mono text-ink-subtle tabular-nums">{v.size}</span>
						</TableCell>
						<TableCell width="fit">
							<span className="font-mono text-mono text-muted-foreground" title={v.shaFull}>
								{v.sha}
							</span>
						</TableCell>
						<TableCell width="grow" className="text-meta text-ink-subtle">
							{v.lockedText}
						</TableCell>
						<TableCell width="fit">
							{!v.isCurrent && (
								<Button size="sm" variant="ghost" onClick={() => onSelectVersion(v.version)}>
									设为当前
								</Button>
							)}
						</TableCell>
					</TableRow>
				))}
			</TableBody>
		</Table>
	);
}

function RefsTab({
	project,
	pkg,
	refs,
	refsError,
	onRetryRefs,
}: {
	project: string;
	pkg: PackageSummary;
	refs: readonly PackageReference[] | undefined;
	refsError: unknown;
	onRetryRefs: (() => void) | undefined;
}) {
	const total = packageRefCount(pkg);
	if (refsError !== undefined) {
		return (
			<ErrorState
				title="无法加载场景引用"
				error={refsError}
				onRetry={onRetryRefs}
				className="my-4"
			/>
		);
	}
	if (refs === undefined) {
		return <TableSkeleton columns={2} rows={Math.max(1, Math.min(total, 3))} />;
	}
	if (refs.length === 0) {
		return (
			<div className="py-6 text-center">
				<p className="m-0 text-body-strong text-foreground">还没有场景引用这个节点包</p>
				<p className="m-0 mt-1.5 text-meta text-muted-foreground">
					场景保存后，最新版本里锁定的节点包版本会出现在这里。
				</p>
			</div>
		);
	}
	return (
		<div>
			<Table aria-label="场景引用">
				<TableHeader>
					<TableRow>
						<TableHead width="grow">场景</TableHead>
						<TableHead width="fit">场景版本</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{refs.map((ref) => (
						<TableRow key={ref.orchestrationId}>
							<TableCell width="grow">
								<Link
									to="/p/$project/orchestrations/$id"
									params={{ project, id: ref.orchestrationId }}
									className="text-body text-foreground no-underline hover:underline"
								>
									<UntrustedText text={ref.name} />
								</Link>
							</TableCell>
							<TableCell width="fit">
								<span className="font-mono text-mono text-ink-subtle">
									<UntrustedText text={ref.version} />
								</span>
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
			{total > refs.length && (
				<p className="m-0 mt-3 text-meta text-muted-foreground">
					另有 {total - refs.length} 个场景锁定了旧版本（场景最新版本未引用这个节点包）
				</p>
			)}
		</div>
	);
}

/** 「导入节点包」弹窗：没有上传接口，给出命令行发布命令与文档链接。 */
export function ImportPackageDialog({
	open,
	onOpenChange,
	returnFocus,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	returnFocus?: RefObject<HTMLButtonElement | null>;
}) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				data-slot="import-package-dialog"
				finalFocus={returnFocus}
				className="max-w-[560px]"
			>
				<DialogHeader>
					<DialogTitle>{PACKAGES_IMPORT.title}</DialogTitle>
					<DialogDescription>{PACKAGES_IMPORT.description}</DialogDescription>
				</DialogHeader>
				<DialogBody>
					<CodeBlock code={PACKAGES_IMPORT.command} wrap="mono" />
					<p className="m-0 mt-3 text-body">
						<DocPageLink page="quickstart" />
						<span className="mx-2 text-muted-foreground">·</span>
						<DocPageLink page="publish" />
					</p>
				</DialogBody>
				<DialogFooter>
					<Button onClick={() => onOpenChange(false)}>关闭</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/** 输入或输出的键，按 schema 里的 order（函数参数顺序）排列；必填的输入、一定会有的输出带 *。 */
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
						className="cursor-help underline decoration-muted-foreground decoration-dotted underline-offset-2"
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
function IoList({ schema, star }: { schema: NodeTypeView["inputs"]; star: string }) {
	const keys = ioKeys(schema);
	if (keys.length === 0) return <span className="text-muted-foreground">—</span>;
	return (
		<span className="font-mono text-mono text-ink-subtle">
			{keys.map(({ key, required, description }, i) => (
				<Fragment key={key}>
					{i > 0 && " "}
					<span className="whitespace-nowrap">
						<IoName name={key} description={description} />
						{required && (
							<span className="text-ink-subtle" title={star}>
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
			{/* `*` 的图例（#815）：只在表里有带 `*` 的名字时写。 */}
			{nodes.some(
				(n) =>
					ioKeys(n.inputs).some((k) => k.required) || ioKeys(n.outputs).some((k) => k.required),
			) && (
				<p className="m-0 mb-1 text-meta text-muted-foreground">
					名字后面带 * 的：输入必填，输出一定会有。
				</p>
			)}
			<Table aria-label="节点类型">
				<TableHeader>
					<TableRow>
						<TableHead width="fit">节点类型</TableHead>
						<TableHead>输入</TableHead>
						<TableHead>输出</TableHead>
						<TableHead>指标与图表</TableHead>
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
									<div className="text-meta text-muted-foreground">
										<UntrustedText text={node.title} />
									</div>
									{summary && (
										<p className="m-0 mt-1 w-72 whitespace-normal text-meta text-ink-subtle">
											<UntrustedText text={summary} />
										</p>
									)}
								</TableCell>
								<TableCell>
									<IoList schema={node.inputs} star="必填" />
								</TableCell>
								<TableCell>
									<IoList schema={node.outputs} star="一定会有" />
								</TableCell>
								<TableCell>
									<MetricsAndChartsCell info={node} />
								</TableCell>
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
		</>
	);
}
