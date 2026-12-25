import { diffDocuments, isEmptyDiff } from "@sfly/orchestration";
import { domainKey, orchestrationsApi, queryKey, type VersionSummaryView } from "@sfly/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
	type KeyboardEvent,
	type ReactNode,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { ErrorMessage } from "#/components/feedback/error-message";
import { notify } from "#/components/feedback/notify";
import { EmptyState, ErrorState } from "#/components/feedback/states";
import { NodeNameInline } from "#/components/node-name";
import { Page, PageHeader, Panel } from "#/components/page";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { ViaTag } from "#/components/via-tag";
import { apiQuery, callApi } from "#/lib/api";
import { cn } from "#/lib/cn";
import { MESSAGE } from "#/lib/copy";
import { formatDateTime } from "#/lib/format";
import { useProject } from "#/lib/project";
import type { TextPart } from "#/lib/untrusted-text";
import { notifyInvalidatedPresets, splitPresetWarnings } from "#/presets/invalidated-toast";
import { Button, buttonVariants } from "@/components/ui/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import {
	ChevronDownIcon,
	ChevronRightIcon,
	ChevronUpIcon,
	HistoryIcon,
	PencilRulerIcon,
	Undo2Icon,
	UploadIcon,
} from "@/components/ui/icon";
import { RowButton } from "@/components/ui/row-button";
import { Skeleton } from "@/components/ui/skeleton";
import { FilterChip, VersionTag } from "@/components/ui/small-parts";
import { nodeName } from "./DocumentDiffView";
import { clearDraft, hasDraft } from "./draft";
import { FieldDiffView } from "./FieldDiffView";
import { versionQuery } from "./queries";
import { marksOf, VersionCanvas } from "./VersionCanvas";
import {
	adjacentVersion,
	canPublish,
	columnLabels,
	type DiffFilterId,
	diffFilters,
	diffMeta,
	diffTitle,
	emptyDiffMessage,
	PUBLISH_NOTICE,
	pickVersion,
	previousVersion,
	publishLabel,
	ROLLBACK_COPY,
	resolveSelection,
	rollbackDialogDescription,
	rollbackDialogTitle,
	rollbackHint,
	rollbackLabel,
	rollbackTarget,
	singlePaneMessage,
	TIMELINE_VISIBLE,
	timelineWindow,
	type VersionState,
	versionMeta,
	versionStateOf,
	versionSummary,
	versionsHeaderSubtitle,
} from "./versions-model";

const useVersion = (orchestrationId: string, number: number | undefined) =>
	useQuery({ ...versionQuery(orchestrationId, number ?? 0), enabled: number !== undefined });

/**
 * 04-G 版本历史（docs/design/iris/M4-spec/pages-admin.md「04-G · 版本历史」）：页头 + 左侧时间线 + 右侧字段级并排 diff。
 *
 * - 草稿 = 最新版本（控制面的 head），更早的都已发布；打开页面默认选中草稿，对比「上一个已发布版本 → 草稿」。
 * - 点时间线卡片选中版本，与它的上一个版本对比（`pickVersion`）；URL 的 `?a=&b=` 照旧记录左右两个版本。
 * - 「回滚到 vN」（沿用原「恢复版本」的能力）= 用该版本的内容新建一个版本，不改写历史。
 * - 「发布 vN」：控制面没有单独的发布动作（在编排画布里保存即生效），点开说明这一点。
 * - 只读画布（节点级 新增 / 修改 / 删除 标记）默认收起；展开后窄屏并排（#813），宽屏（≥1536）上下分屏、
 *   每块画布占满一整行宽度，节点缩放可读。
 */
export function VersionHistory({
	orchestrationId,
	a,
	b,
	onPick,
}: {
	orchestrationId: string;
	a: number | undefined;
	b: number | undefined;
	onPick: (next: { a?: number; b?: number }) => void;
}) {
	const project = useProject();
	const orchestration = useQuery(
		apiQuery(orchestrationsApi.get, { params: { id: orchestrationId } }),
	);
	const versions = useQuery(
		apiQuery(orchestrationsApi.versions, { params: { id: orchestrationId } }),
	);
	const list = useMemo(() => versions.data?.versions ?? [], [versions.data]);
	const latest = list[0]?.number;
	const selection = useMemo(() => resolveSelection(list, a, b), [list, a, b]);
	const versionA = useVersion(orchestrationId, selection.a);
	const versionB = useVersion(orchestrationId, selection.b);
	// 当前草稿（最新版本）相对上一个版本有没有变更：决定页头的「发布 vN」能不能点。
	const draftLatest = useVersion(orchestrationId, latest);
	const draftPrev = useVersion(orchestrationId, list[1]?.number);
	const draftDiff = useMemo(
		() =>
			draftLatest.data && draftPrev.data
				? diffDocuments(draftPrev.data.document, draftLatest.data.document)
				: null,
		[draftLatest.data, draftPrev.data],
	);
	const diff = useMemo(
		() =>
			versionA.data && versionB.data
				? diffDocuments(versionA.data.document, versionB.data.document)
				: null,
		[versionA.data, versionB.data],
	);
	const [rollingBack, setRollingBack] = useState<VersionSummaryView | null>(null);
	const [publishOpen, setPublishOpen] = useState(false);
	// Diff 顶部按节点筛选：换对比的版本时回到「全部」。
	const [filter, setFilter] = useState<DiffFilterId>("all");
	const selectionKey = `${selection.a ?? ""}:${selection.b ?? ""}`;
	// biome-ignore lint/correctness/useExhaustiveDependencies: selectionKey 代表选中的一对版本，变了才重置筛选
	useEffect(() => setFilter("all"), [selectionKey]);

	const name = orchestration.data?.name ?? "…";
	const subtitle = <UntrustedParts parts={versionsHeaderSubtitle(name, list)} />;
	const editorLink = (
		<Link
			to="/p/$project/orchestrations/$id"
			params={{ project, id: orchestrationId }}
			className={buttonVariants({ variant: "default" })}
		>
			<PencilRulerIcon />
			打开编排画布
		</Link>
	);

	if (versions.data === undefined) {
		return (
			<Page>
				<PageHeader title="版本历史" description={subtitle} actions={editorLink} />
				{versions.isError ? (
					<ErrorState
						title="无法加载版本历史"
						error={versions.error}
						onRetry={() => versions.refetch()}
					/>
				) : (
					<output aria-label={MESSAGE.loading} aria-busy="true" className="flex flex-col gap-2">
						<Skeleton className="h-8 w-72" />
						<Skeleton className="h-8 w-72" />
					</output>
				)}
			</Page>
		);
	}
	if (list.length === 0) {
		return (
			<Page>
				{/* 没有版本时「打开编排画布」只在空状态里放一个（#1061），页头不再重复。 */}
				<PageHeader title="版本历史" description={subtitle} />
				<Panel>
					<EmptyState
						icon={<HistoryIcon />}
						title="还没有保存过版本"
						description="在编排画布里保存后，这里会列出每个版本的作者和时间。"
					>
						{editorLink}
					</EmptyState>
				</Panel>
			</Page>
		);
	}

	const target = rollbackTarget(selection);
	const targetVersion = target === undefined ? undefined : list.find((v) => v.number === target);
	const next = latest === undefined ? undefined : latest + 1;
	const publishable = canPublish(list, draftDiff);
	const columns = columnLabels(list, selection);
	const metaParts: TextPart[] | null = versionB.data
		? diff
			? diffMeta(diff, versionB.data)
			: versionMeta(versionB.data)
		: null;
	const message = !selection.comparing
		? singlePaneMessage(selection)
		: diff !== null && isEmptyDiff(diff)
			? emptyDiffMessage(
					selection.b === latest,
					selection.a,
					selection.b === undefined ? undefined : previousVersion(list, selection.b),
				)
			: undefined;
	const diffError = versionA.isError ? versionA.error : versionB.isError ? versionB.error : null;
	const retryDiff = () => {
		if (versionA.isError) void versionA.refetch();
		if (versionB.isError) void versionB.refetch();
	};
	const footer =
		target !== undefined &&
		targetVersion !== undefined &&
		next !== undefined &&
		latest !== undefined ? (
			<div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border pt-5">
				<Button onClick={() => setRollingBack(targetVersion)}>
					<Undo2Icon />
					{rollbackLabel(target)}
				</Button>
				<span className="text-caption text-muted-foreground">
					{rollbackHint(target, next, latest)}
				</span>
			</div>
		) : undefined;
	const panes = [
		selection.comparing && selection.a !== undefined && selection.b !== undefined
			? { side: "a" as const, number: selection.a, query: versionA }
			: null,
		selection.b !== undefined ? { side: "b" as const, number: selection.b, query: versionB } : null,
	].filter((p) => p !== null);

	return (
		<Page>
			<PageHeader
				title="版本历史"
				description={subtitle}
				actions={
					<div className="flex items-center gap-2">
						{editorLink}
						{latest !== undefined && (
							<Button
								variant="primary"
								disabled={!publishable}
								title={publishable ? undefined : PUBLISH_NOTICE.disabled}
								onClick={() => setPublishOpen(true)}
							>
								<UploadIcon />
								{publishLabel(latest)}
							</Button>
						)}
					</div>
				}
			/>
			{/* 时间线 380（轨道 12 + 卡片 352），间距 16，diff 面板吃掉剩余宽度（1920 下约 1248）；更窄时上下排。 */}
			<div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[380px_minmax(0,1fr)]">
				<Timeline
					orchestrationId={orchestrationId}
					list={list}
					selected={selection.b}
					onPick={onPick}
				/>
				<DiffPanel
					title={diffTitle(list, selection) ?? "差异"}
					meta={metaParts}
					columns={columns}
					filter={
						diff && selection.comparing ? (
							<DiffFilterChips diff={diff} value={filter} onChange={setFilter} />
						) : undefined
					}
					footer={footer}
				>
					{diffError ? (
						<ErrorState title="无法加载版本差异" error={diffError} onRetry={retryDiff} />
					) : message !== undefined ? (
						<p className="m-0 text-meta text-muted-foreground">{message}</p>
					) : diff && selection.comparing ? (
						<FieldDiffView diff={diff} filter={filter} />
					) : (
						<p className="m-0 text-meta text-muted-foreground">{MESSAGE.loading}</p>
					)}
				</DiffPanel>
			</div>
			<VersionCanvases comparing={selection.comparing}>
				{panes.map((pane) => (
					<Panel key={pane.side} className="flex min-h-0 flex-col">
						<div className="flex h-10 items-center gap-2 border-b border-border px-3 text-meta text-ink-subtle">
							{selection.comparing && (
								<span className="font-mono text-muted-foreground">{pane.side.toUpperCase()}</span>
							)}
							<span className="font-mono text-mono text-foreground">v{pane.number}</span>
							{pane.query.data && (
								<span className="truncate">
									<UntrustedText text={pane.query.data.author} />
									<ViaTag via={pane.query.data.author_via} /> ·{" "}
									<span className="font-mono">{formatDateTime(pane.query.data.created_at)}</span>
								</span>
							)}
							<span className="ml-auto text-muted-foreground">只读</span>
						</div>
						<div className="relative flex-1">
							{pane.query.data ? (
								<VersionCanvas
									label={`版本 ${pane.number}（只读）`}
									document={pane.query.data.document}
									marks={diff && selection.comparing ? marksOf(diff, pane.side) : undefined}
								/>
							) : pane.query.isError ? (
								<ErrorState
									title={`无法加载版本 ${pane.number}`}
									error={pane.query.error}
									onRetry={() => pane.query.refetch()}
								/>
							) : (
								<Skeleton className="absolute inset-3" />
							)}
						</div>
					</Panel>
				))}
			</VersionCanvases>
			{latest !== undefined && next !== undefined && (
				<>
					<PublishDialog open={publishOpen} latest={latest} onClose={() => setPublishOpen(false)} />
					<RollbackDialog
						orchestrationId={orchestrationId}
						version={rollingBack}
						next={next}
						onClose={() => setRollingBack(null)}
						onRolledBack={(from, to) => {
							setRollingBack(null);
							notify.success(ROLLBACK_COPY.done(from, to));
							onPick({ a: from, b: to });
						}}
					/>
				</>
			)}
		</Page>
	);
}

/**
 * 时间线：1px 轨道、9px 圆点、版本卡（版本号 mono、草稿 / 已发布标签、保存时间与作者、一行变更摘要）。
 * 默认显示最近 5 个，更早的用「查看更早 N 个版本」展开。点卡片选中（与它的上一个版本对比）；↑ / ↓ 在可见的
 * 相邻版本间移动并选中（docs/design/iris/M4-spec/pages-admin.md「04-G · 版本历史」的「交互与键盘」）。
 */
function Timeline({
	orchestrationId,
	list,
	selected,
	onPick,
}: {
	orchestrationId: string;
	list: readonly VersionSummaryView[];
	selected: number | undefined;
	onPick: (next: { a?: number; b?: number }) => void;
}) {
	const [showAll, setShowAll] = useState(false);
	const listRef = useRef<HTMLUListElement>(null);
	const { visible, hidden } = timelineWindow(list, selected, showAll);
	const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
		if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
		event.preventDefault();
		const nextNumber = adjacentVersion(visible, selected, event.key === "ArrowUp" ? -1 : 1);
		if (nextNumber === undefined || nextNumber === selected) return;
		// 目标卡片已经在可见窗口里：先把焦点移过去，再选中（节点按版本号作 key，重渲染后焦点还在它上面）。
		listRef.current?.querySelector<HTMLButtonElement>(`[data-version="${nextNumber}"]`)?.focus();
		onPick(pickVersion(list, nextNumber));
	};
	return (
		<div className="min-w-0">
			<div className="relative">
				{/* 轨道在第一张卡顶端 +28 到末张卡底端 −28（设计稿：5 张卡 totalH 412 → 356 高）。 */}
				<div
					aria-hidden="true"
					className="pointer-events-none absolute top-7 bottom-7 left-3 w-px bg-border"
				/>
				<ul ref={listRef} aria-label="版本" className="m-0 flex list-none flex-col gap-2 p-0 pl-7">
					{visible.map((version) => (
						<TimelineRow
							key={version.number}
							orchestrationId={orchestrationId}
							list={list}
							version={version}
							state={versionStateOf(list, version.number)}
							selected={version.number === selected}
							onSelect={() => onPick(pickVersion(list, version.number))}
							onKeyDown={onKeyDown}
						/>
					))}
				</ul>
			</div>
			{hidden > 0 && (
				<Button variant="ghost" size="sm" className="mt-2 ml-4" onClick={() => setShowAll(true)}>
					<ChevronDownIcon />
					查看更早 {hidden} 个版本
				</Button>
			)}
			{showAll && list.length > TIMELINE_VISIBLE && (
				<Button variant="ghost" size="sm" className="mt-2 ml-4" onClick={() => setShowAll(false)}>
					<ChevronUpIcon />
					收起更早版本
				</Button>
			)}
		</div>
	);
}

function TimelineRow({
	orchestrationId,
	list,
	version,
	state,
	selected,
	onSelect,
	onKeyDown,
}: {
	orchestrationId: string;
	list: readonly VersionSummaryView[];
	version: VersionSummaryView;
	state: VersionState;
	selected: boolean;
	onSelect(): void;
	onKeyDown(event: KeyboardEvent<HTMLButtonElement>): void;
}) {
	const prev = previousVersion(list, version.number);
	const current = useVersion(orchestrationId, version.number);
	const before = useVersion(orchestrationId, prev);
	const diff = useMemo(
		() =>
			current.data && before.data
				? diffDocuments(before.data.document, current.data.document)
				: null,
		[current.data, before.data],
	);
	const summary = versionSummary(state === "draft", prev, diff);
	return (
		<li className="relative">
			<span
				aria-hidden="true"
				className={cn(
					"absolute top-4 -left-5 size-2 rounded-full",
					selected ? "bg-primary" : "bg-border-strong",
				)}
			/>
			<RowButton
				type="button"
				data-version={version.number}
				aria-current={selected ? "true" : undefined}
				onClick={onSelect}
				onKeyDown={onKeyDown}
				className={cn(
					"h-auto flex-col items-stretch gap-0 overflow-hidden rounded-lg border px-4 pt-3 pb-1 text-left",
					selected
						? "border-primary bg-selection text-foreground hover:bg-selection"
						: "border-border bg-card text-ink-subtle hover:bg-secondary hover:text-foreground",
				)}
			>
				<span className="flex items-center justify-between gap-2">
					<span className="font-mono text-body font-medium text-foreground">v{version.number}</span>
					<VersionTag state={state} />
				</span>
				<span className="mt-1 flex min-w-0 items-center gap-1 font-mono text-mono-sm text-muted-foreground">
					<span className="shrink-0">{formatDateTime(version.created_at)}</span>
					<span aria-hidden="true">·</span>
					<span className="truncate">
						<UntrustedText text={version.author} />
					</span>
					<ViaTag via={version.author_via} />
				</span>
				{/* 摘要固定占一行高：差异还没取到时也不让卡片高度跳一下。 */}
				<span className="block h-4 truncate text-caption text-ink-subtle">{summary ?? ""}</span>
			</RowButton>
		</li>
	);
}

/**
 * Diff 顶部的摘要 / 筛选 chip：先是「全部 N」，再是每个涉及的节点（显示名称（节点 ID）或节点 ID + 它的变更行数），
 * 有别的变更（场景设置、连线、注释框、布局）时再加「其他变更」。点哪个就只看哪一组；默认「全部」。
 */
function DiffFilterChips({
	diff,
	value,
	onChange,
}: {
	diff: Parameters<typeof diffFilters>[0];
	value: DiffFilterId;
	onChange: (next: DiffFilterId) => void;
}) {
	const filters = diffFilters(diff);
	if (filters.length <= 1) return null;
	return (
		<fieldset
			aria-label="按节点筛选差异"
			className="m-0 mt-3 flex min-w-0 flex-wrap items-center gap-2 border-0 p-0"
		>
			{filters.map((f) => (
				<FilterChip
					key={f.id}
					pressed={value === f.id}
					count={f.count}
					onClick={() => onChange(f.id)}
				>
					{f.node ? <NodeNameInline node={nodeName(f.node)} /> : f.label}
				</FilterChip>
			))}
		</fieldset>
	);
}

/** 右侧 diff 面板：固定 600 高（4px 刻度；含顶部按节点筛选的 chip 与底部回滚区），内容多了在中间一段内部滚动；底部是回滚按钮和提示。 */
function DiffPanel({
	title,
	meta,
	columns,
	filter,
	footer,
	children,
}: {
	title: string;
	meta: TextPart[] | null;
	columns: { left: string; right: string } | undefined;
	filter: ReactNode;
	footer: ReactNode;
	children: ReactNode;
}) {
	return (
		<Panel aria-label="差异" className="flex h-[600px] min-w-0 flex-col px-6 pt-5 pb-7">
			<h2 className="m-0 text-lead text-foreground">{title}</h2>
			{meta && (
				<p className="m-0 mt-1 text-caption text-muted-foreground">
					<UntrustedParts parts={meta} />
				</p>
			)}
			<div className="mt-3 border-t border-border" />
			{filter}
			{columns && (
				<div className="mt-3 grid grid-cols-1 gap-2 text-caption font-medium lg:grid-cols-[minmax(0,1fr)_44px_minmax(0,1fr)]">
					<span className="text-muted-foreground">{columns.left}</span>
					<span aria-hidden="true" className="hidden lg:block" />
					<span className="text-(--primary)">{columns.right}</span>
				</div>
			)}
			<div className="mt-3 min-h-0 flex-1 overflow-y-auto">{children}</div>
			{footer}
		</Panel>
	);
}

/**
 * 只读画布默认收起（#813）：差异列表已经说清改了什么，画布只在要对照位置、连线时展开。按钮是普通的展开按钮
 * （`aria-expanded`），键盘 Enter / 空格开关；展开后把按钮和画布一起滚进视野。左右是同一个版本或只有一个版本时
 * 只有一块画布，按钮写「查看画布」。对照时窄屏两块并排；宽屏（≥1536，1920 等）上下分屏、每块占满整行宽度，
 * 不再把节点缩成看不清的缩略图。
 */
function VersionCanvases({ comparing, children }: { comparing: boolean; children: ReactNode }) {
	const [open, setOpen] = useState(false);
	const id = useId();
	const section = useRef<HTMLElement>(null);
	useEffect(() => {
		if (open) section.current?.scrollIntoView({ block: "nearest" });
	}, [open]);
	return (
		<section ref={section} aria-label="画布" className="mt-4 flex scroll-my-6 flex-col gap-3">
			<div>
				<Button
					aria-expanded={open}
					aria-controls={open ? id : undefined}
					onClick={() => setOpen((v) => !v)}
				>
					<ChevronRightIcon
						className="transition-[rotate] duration-(--dur-3) ease-out motion-reduce:transition-none"
						style={{ rotate: open ? "90deg" : "0deg" }}
					/>
					{comparing ? "对照画布" : "查看画布"}
				</Button>
			</div>
			{open && (
				<div
					id={id}
					className={cn(
						"grid h-[70vh] min-h-90 gap-3",
						comparing ? "grid-cols-2 2xl:h-[140vh] 2xl:grid-cols-1 2xl:grid-rows-2" : "grid-cols-1",
					)}
				>
					{children}
				</div>
			)}
		</section>
	);
}

/** 发布说明弹窗：设计稿的「发布 v12」没有对应的控制面动作，点开说明「在画布里保存即生效」。 */
function PublishDialog({
	open,
	latest,
	onClose,
}: {
	open: boolean;
	latest: number;
	onClose: () => void;
}) {
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next) onClose();
			}}
		>
			<DialogContent data-slot="publish-dialog" className="max-w-[560px]">
				<DialogHeader>
					<DialogTitle>{publishLabel(latest)}</DialogTitle>
					<DialogDescription>{PUBLISH_NOTICE.description}</DialogDescription>
				</DialogHeader>
				<DialogBody>
					<p className="m-0 text-body text-ink-subtle">{PUBLISH_NOTICE.detail(latest)}</p>
				</DialogBody>
				<DialogFooter>
					<Button onClick={onClose}>{PUBLISH_NOTICE.close}</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/**
 * 回滚确认：用旧版本的内容生成一个新版本（不改写历史），语义与原「恢复版本」相同。确认按钮是危险操作的描边样式
 * （`danger`：透明底 + danger 描边和文字，不用实心红；docs/design/iris/M4-spec/SPEC.md 的 5.8「Modal 与危险确认」）。
 */
function RollbackDialog({
	orchestrationId,
	version,
	next,
	onClose,
	onRolledBack,
}: {
	orchestrationId: string;
	version: VersionSummaryView | null;
	next: number;
	onClose: () => void;
	onRolledBack: (from: number, to: number) => void;
}) {
	const queryClient = useQueryClient();
	const draftExists = useMemo(
		() => version !== null && hasDraft(orchestrationId),
		[version, orchestrationId],
	);
	const rollback = useMutation({
		mutationFn: (number: number) =>
			callApi(orchestrationsApi.restoreVersion, {
				params: { id: orchestrationId, number: String(number) },
			}),
		onSuccess: (saved, from) => {
			// 本地草稿基于旧的最新版本；回滚后从新版本开始编辑。
			clearDraft(orchestrationId);
			queryClient.removeQueries({
				queryKey: queryKey(orchestrationsApi.head, { params: { id: orchestrationId } }),
			});
			void queryClient.invalidateQueries({ queryKey: domainKey(orchestrationsApi.get) });
			onRolledBack(from, saved.number);
			const { presets } = splitPresetWarnings(saved.warnings);
			notifyInvalidatedPresets(presets);
		},
	});
	return (
		<Dialog
			open={version !== null}
			onOpenChange={(open) => {
				if (!open) {
					rollback.reset();
					onClose();
				}
			}}
		>
			<DialogContent data-slot="rollback-dialog">
				{version && (
					<>
						<DialogHeader>
							<DialogTitle>{rollbackDialogTitle(version.number)}</DialogTitle>
							<DialogDescription>
								<UntrustedParts parts={rollbackDialogDescription(version, next)} />
							</DialogDescription>
						</DialogHeader>
						{(draftExists || rollback.error) && (
							<DialogBody>
								{draftExists && (
									<p className="m-0 text-body text-warn">{ROLLBACK_COPY.draftWarning}</p>
								)}
								{rollback.error && (
									<p role="alert" className="m-0 text-body text-danger">
										{ROLLBACK_COPY.errorPrefix}
										<ErrorMessage error={rollback.error} />
									</p>
								)}
							</DialogBody>
						)}
						<DialogFooter>
							<Button variant="ghost" onClick={onClose}>
								取消
							</Button>
							<Button
								variant="danger"
								disabled={rollback.isPending}
								onClick={() => rollback.mutate(version.number)}
							>
								{rollback.isPending ? ROLLBACK_COPY.pending : ROLLBACK_COPY.confirm(next)}
							</Button>
						</DialogFooter>
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}
