import { nameBeforeId } from "@sfly/orchestration";
import {
	type AttemptView,
	LOG_LEVELS,
	type LogLineView,
	type NodeRunView,
	type RunLogLine,
	type RunView,
	type StoredOrchestrationDocument,
} from "@sfly/schema";
import { ChevronDownIcon, ChevronUpIcon, DownloadIcon, SearchIcon, XIcon } from "lucide-react";
import {
	type KeyboardEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { type ActionFilter, NO_FILTER } from "#/actions/action-details";
import { actionCount } from "#/actions/action-table";
import { useActionSummary } from "#/actions/use-task-actions";
import { ResizeHandle } from "#/components/ResizeHandle";
import { useShortcut } from "#/components/shortcuts";
import { MemberText, UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { ACTION, attemptLabel, LOG_LEVEL_LABEL, MESSAGE, TERM } from "#/lib/copy";
import { formatInteger, formatMetric } from "#/lib/format";
import { member } from "#/lib/member-fields";
import { STATUS_POLL_MS } from "#/lib/polling";
import { nodeNameParts } from "#/lib/run-names";
import { shortcutText } from "#/lib/shortcuts";
import { fixed, joinParts, type TextPart, untrustedPartsPlain } from "#/lib/untrusted-text";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList } from "@/components/ui/tabs";
import { Truncate } from "@/components/ui/truncate";
import { ActionsTab } from "./ActionsTab";
import { ArtifactsTab, AttemptsTab, IoTab, noAttempt } from "./AttemptTabs";
import { CHARTS_MIN_HEIGHT } from "./ChartWorkspace";
import { Hint } from "./Hint";
import { LogList, type LogPaging, type LogReveal } from "./LogList";
import { LOG_TIME_KINDS, type LogTimeKind, setLogTimeKind, useLogTimeKind } from "./log-time-kind";
import { type LogMoment, needsNode, panelOpen, readsLogs } from "./monitor-scope";
import { PLATFORM_KEY, useMonitor, useMonitorActions, useScope } from "./monitor-state";
import { PanelTabTrigger } from "./PanelTabTrigger";
import { usePanelWanted } from "./panel-height";
import type { PanelTab } from "./run-link";
import { runLineKey } from "./run-log-reader";
import { logFileProblemsNote, logOrigin, logScope } from "./run-model";
import type { LoadedLine } from "./task-log-reader";
import { type RunLogs, runLogDownloadPath, useRunLogs } from "./use-run-logs";
import { type TaskLogs, taskLogDownloadPath, useTaskLogs } from "./use-task-logs";

const TABS: [PanelTab, string][] = [
	["logs", "日志"],
	["actions", TERM.action],
	["attempts", "尝试"],
	["io", "输入输出"],
	["artifacts", "产物"],
];

/** 日志级别筛选：只看这一级及以上。 */
type MinLevel = "all" | "info" | "warn" | "error";
const MIN_LEVELS: [MinLevel, string][] = [
	["all", "全部"],
	["info", LOG_LEVEL_LABEL.info],
	["warn", LOG_LEVEL_LABEL.warn],
	["error", LOG_LEVEL_LABEL.error],
];
const levelsFrom = (min: MinLevel): LogLineView["level"][] =>
	min === "all" ? [] : LOG_LEVELS.slice(LOG_LEVELS.indexOf(min));

/** 第 `index` 个匹配行的键：下标为负或越界时给 `null`（`noUncheckedIndexedAccess` 下 `keys[index]` 是 `string | undefined`）。 */
const keyAt = (keys: readonly string[], index: number): string | null =>
	index < 0 ? null : (keys[index] ?? null);

const COLLAPSED_HEIGHT = 37;

/**
 * 底部面板（原型 bpBody）：日志、动作、尝试、输入输出、产物五个页签，范围跟随时间线上选中的节点
 * （共享状态 scope，规则在 monitor-scope.ts）；没有选中节点时跟随图表工作区的节点筛选（共享状态 filter），两者都没有时是全部节点：
 * 日志页签把范围内节点的日志合并显示（#222、#224），点来源节点名切到这个节点的单节点日志。
 * 节点有多次尝试时可以切换尝试（默认最近一次）。上沿可以拖动调整高度，双击恢复默认（按内容定高度、按内容自动收起）。
 * 页签与展开状态在共享状态里（顶栏的失败摘要会切到「尝试」页签）。用户还没有展开 / 收起、拖动或切换过页签时，
 * 日志页签没有内容（选中的节点还没开始、或日志加载完是空的）就自动收起，把高度让给图表；日志到了再自动展开。
 * 展开时按内容定高度（内容排开要多高就多高，最高 `cap`，多出来的高度给时间线，#809），拖动调整后用拖动的高度。
 */
export function BottomPanel({
	run,
	doc,
	chartsReserved,
	cap,
	onWantedHeight,
}: {
	run: RunView;
	doc: StoredOrchestrationDocument | undefined;
	/** 图表工作区要留出的高度（px）：面板最高到容器的高度减去它，见 `CHARTS_RESERVED_HEIGHT`。 */
	chartsReserved: number;
	/** 默认版面里面板最高的高度（px，`panelCap`）：按内容定高度，内容比它高时停在这里、在里面滚动。 */
	cap: number;
	/** 面板要的高度（px）报告给详情：剩下的高度给时间线（`timelineBodyMax`）。 */
	onWantedHeight: (height: number) => void;
}) {
	const zoom = useMonitor((s) => s.zoom);
	const filter = useMonitor((s) => s.filter);
	const filtered = filter ? [...filter].filter((k) => k !== PLATFORM_KEY).length : 0;
	const scope = useScope(run);
	const { selected, node, attempt, tab } = scope;
	const actions = useMonitorActions();
	const [height, setHeight] = useState<number | null>(null);
	const panel = useRef<HTMLElement>(null);
	/** 「动作」页签的筛选条件，记在这里：切到日志再回来还在；换了尝试（任务）就回到不筛选。 */
	const [actionFilterOf, setActionFilterOf] = useState<{ taskId: string; filter: ActionFilter }>();
	const logTab = useRef<HTMLButtonElement>(null);
	const showOrigin = useCallback(
		(line: RunLogLine) =>
			actions.report({
				type: "origin",
				node: { chainInstanceId: line.chain_instance_id, nodeId: line.node_id },
				taskId: line.task_id,
			}),
		[actions],
	);
	const [minLevel, setMinLevel] = useState<MinLevel>("all");
	const levels = levelsFrom(minLevel);
	const levelFiltered = minLevel !== "all";
	// 日志在这里读，不在日志页签的内容里：面板按内容自动收起要先知道日志有没有内容，收起时内容也就不必挂着。
	// 选中节点时读它那一次尝试的日志，没有选中节点时读合并日志；不在日志页签、或用户收起了面板时不读。
	const mergedScope = useMemo(() => logScope(run, filter), [run, filter]);
	/** 没有选中节点时日志页签下载的合并日志：范围与合并视图相同。 */
	const mergedDownload = useMemo(
		() => runLogDownloadPath(run.id, mergedScope),
		[run.id, mergedScope],
	);
	const reading = readsLogs(scope);
	const taskLogs = useTaskLogs(reading && attempt ? attempt.task_id : null, levels, scope.locate);
	const runLogs = useRunLogs(reading && !node ? run.id : null, mergedScope, levels);
	const collapsed = !panelOpen(scope, hasNoLogs(attempt ? taskLogs : runLogs, levelFiltered));
	// 日志搜索：匹配在服务端做（只回来匹配的行；在打码之后的正文上匹配，secret 原文搜不到），
	// 普通的读取器同时留着、不卸载：搜索时列表换成匹配行，清除搜索换回来，已经加载的行还在，再滚回开始搜索时的位置。
	const [searchText, setSearchText] = useState("");
	/** 提交过的搜索词（按过回车）：空串是没有在搜索。 */
	const [grep, setGrep] = useState("");
	const searching = grep !== "";
	const searchBox = useRef<HTMLInputElement>(null);
	const [wantSearchFocus, setWantSearchFocus] = useState(false);
	const searchTaskLogs = useTaskLogs(
		searching && reading && attempt ? attempt.task_id : null,
		levels,
		null,
		grep,
	);
	const searchRunLogs = useRunLogs(
		searching && reading && !node ? run.id : null,
		mergedScope,
		levels,
		grep,
	);
	const searchLogs = attempt ? searchTaskLogs : searchRunLogs;
	/** 已加载的匹配行的键，按时间先后（列表里的顺序）：时间范围的过滤与 LogsView 相同。 */
	const matchKeys = useMemo(() => {
		const inside = (l: LogLineView) =>
			!zoom ||
			(l.time !== null && Date.parse(l.time) >= zoom.start && Date.parse(l.time) <= zoom.end);
		return attempt
			? searchTaskLogs.lines.filter(inside).map(seqKey)
			: searchRunLogs.lines.filter(inside).map(runLineKey);
	}, [attempt, searchTaskLogs.lines, searchRunLogs.lines, zoom]);
	/**
	 * 当前那一处匹配是哪次搜索选中的：搜索词变了、或匹配行不在了（级别、范围变了）时回到已加载的最后
	 * 一处（最新的一处）——日志面板本来就停在末尾，搜索从这里往回找；往前读回更早的匹配时这一处不会跟着变。
	 */
	const [cursor, setCursor] = useState<{ grep: string; key: string } | null>(null);
	const current =
		grep === "" || matchKeys.length === 0
			? null
			: cursor?.grep === grep && matchKeys.includes(cursor.key)
				? cursor.key
				: (matchKeys.at(-1) ?? null);
	/** 要求列表滚到某一行（新的 `id` 时）：跳到某一处匹配，或清除搜索后回到开始搜索时的位置。 */
	const [spot, setSpot] = useState<{
		id: number;
		key: string;
		align?: "center" | "start";
		/** false：只滚过去、不标出这一行（清除搜索后回到原来的位置，那里没有「在这里」的意思）。 */
		mark?: boolean;
	} | null>(null);
	const spotId = useRef(0);
	const scrollTo = useCallback((key: string, align: "center" | "start" = "center", mark = true) => {
		spotId.current += 1;
		setSpot({ id: spotId.current, key, align, mark });
	}, []);
	/** 开始搜索时视口的第一行：清除搜索后回到这里。 */
	const restoreAt = useRef<string | null>(null);
	/** 列表报上来的视口第一行。 */
	const firstRow = useRef<string | null>(null);
	const onFirstRow = useCallback((key: string | null) => {
		firstRow.current = key;
	}, []);
	/** 往前翻匹配时记下原来的第一处：更早的匹配读回来以后跳到它前面那一处。 */
	const pendingOlder = useRef<string | null>(null);
	// 换了任务、尝试或范围：搜索词留着（在另一个节点上找同一个词也说得通），「开始搜索时的位置」作废。
	const sourceKey = `${attempt?.task_id ?? ""}\u0000${run.id}\u0000${mergedScope?.join("\u0000") ?? ""}`;
	const source = useRef(sourceKey);
	if (source.current !== sourceKey) {
		source.current = sourceKey;
		restoreAt.current = null;
		pendingOlder.current = null;
	}
	// 选定了某一处匹配就滚到它（开始搜索时是已加载的第一处）。
	useEffect(() => {
		if (current !== null) scrollTo(current);
	}, [current, scrollTo]);
	// 更早的匹配读回来了：跳到原来的第一处之前那一处。
	useEffect(() => {
		const anchor = pendingOlder.current;
		if (anchor === null) return;
		// anchor 不在列表里（`-1`）或是第一处（`0`）时下标为负，`keyAt` 给 `null`。
		const previous = keyAt(matchKeys, matchKeys.indexOf(anchor) - 1);
		if (previous !== null) {
			pendingOlder.current = null;
			setCursor({ grep, key: previous });
			return;
		}
		// 更早的匹配已经没有了：不再等，停在原处。
		if (!searchLogs.hasOlder) pendingOlder.current = null;
	}, [matchKeys, grep, searchLogs.hasOlder]);
	/** 在匹配之间走一步：`1` 往后（更晚），`-1` 往前（更早）；到头回绕。往前到了已加载的第一处时先读更早的匹配。 */
	const moveMatch = useCallback(
		(step: 1 | -1) => {
			if (matchKeys.length === 0) return;
			const first = keyAt(matchKeys, 0);
			const last = keyAt(matchKeys, matchKeys.length - 1);
			// 空列表上面已经返回，这里只是让下标访问都换成确切的值。
			if (first === null || last === null) return;
			const at = current === null ? -1 : matchKeys.indexOf(current);
			if (step === 1) {
				setCursor({ grep, key: keyAt(matchKeys, at + 1) ?? first });
				return;
			}
			const previous = keyAt(matchKeys, at - 1);
			if (previous !== null) {
				setCursor({ grep, key: previous });
				return;
			}
			if (at === 0 && searchLogs.hasOlder) {
				pendingOlder.current = first;
				searchLogs.loadOlder();
				return;
			}
			setCursor({ grep, key: last });
		},
		[matchKeys, current, grep, searchLogs.hasOlder, searchLogs.loadOlder],
	);
	const clearSearch = useCallback(() => {
		setSearchText("");
		setGrep("");
		setCursor(null);
		pendingOlder.current = null;
		const back = restoreAt.current;
		restoreAt.current = null;
		// 换回普通的日志，把开始搜索时视口顶部的那一行放回顶部；只滚不标出（那里没有「在这里」的意思）。
		if (back !== null) scrollTo(back, "start", false);
	}, [scrollTo]);
	/** 提交输入框里的搜索词：只在从没搜索时记下视口的第一行，改了词再搜仍回到开始搜索时的位置。 */
	const submitSearch = useCallback(() => {
		const text = searchText.trim();
		if (text === "") {
			clearSearch();
			return;
		}
		if (!searching) restoreAt.current = firstRow.current;
		setSearchText(text);
		setCursor(null);
		setGrep(text);
	}, [searchText, searching, clearSearch]);
	const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (e.key === "Escape") {
			// Esc 只清搜索，不交给页面（页面上的 Esc 是取消选中节点）。
			e.preventDefault();
			e.stopPropagation();
			clearSearch();
			return;
		}
		if (e.key === "Enter") {
			e.preventDefault();
			// 已经在搜同一个词：回车往后（更晚）翻、Shift+回车往前翻；否则提交输入框里的词。
			if (searching && searchText.trim() === grep) moveMatch(e.shiftKey ? -1 : 1);
			else submitSearch();
			return;
		}
		if (e.key === "ArrowDown" && searching) {
			e.preventDefault();
			moveMatch(1);
			return;
		}
		if (e.key === "ArrowUp" && searching) {
			e.preventDefault();
			moveMatch(-1);
		}
	};
	// 匹配个数的说法：当前是第几处 / 已加载的几处；更早的匹配还没读回来时带 `+`。
	const matchCount = current === null ? -1 : matchKeys.indexOf(current) + 1;
	const countText = !searching
		? null
		: !searchLogs.loaded
			? "…"
			: matchKeys.length === 0
				? "没有匹配"
				: `${formatInteger(matchCount)} / ${formatInteger(matchKeys.length)}${searchLogs.hasOlder ? "+" : ""}`;
	// 「/」打开日志搜索：切到日志页签、展开面板，焦点放进搜索框。
	useShortcut("monitor-log-search", () => {
		if (tab !== "logs") actions.report({ type: "tab", tab: "logs" });
		if (collapsed) actions.report({ type: "panel", open: true });
		setWantSearchFocus(true);
	});
	// 搜索框要等面板展开后的那一轮渲染才有：有了再聚焦，没有就等下一轮。
	useEffect(() => {
		if (!wantSearchFocus) return;
		const box = searchBox.current;
		if (!box) return;
		setWantSearchFocus(false);
		box.focus();
		box.select();
	});
	/** E 切到只看 ERROR 之前的级别：再按一次恢复。 */
	const levelBeforeErrors = useRef<MinLevel>("all");
	useShortcut("monitor-errors-only", () => {
		if (tab === "logs" && minLevel === "error") {
			setMinLevel(levelBeforeErrors.current);
			return;
		}
		if (minLevel !== "error") levelBeforeErrors.current = minLevel;
		setMinLevel("error");
		actions.report({ type: "tab", tab: "logs" });
	});
	const logTimeKind = useLogTimeKind();

	// 收起时只剩标签行；默认从内容的高度起（时间线、图表工作区都按内容排完还有剩的归面板，不在中间留空白）；拖动以后是拖到的高度。
	// 默认的高度最高到图表工作区和底部面板共有的高度减去图表要留的高度（`chartsReserved`）：窗口变矮、时间线调高时先压面板，
	// 图表至少有那么高；窗口矮到两样都放不下时面板最矮是标签行（`minHeight`），图表再让到工具栏的高度，总在窗口里。
	const highest = `calc(100% - ${chartsReserved}px)`;
	// 用户自己拖高的：拖是明确的选择（要看日志、动作表），只留图表工具栏的高度；预留的高度只管默认的版面。
	const draggedHighest = `calc(100% - ${CHARTS_MIN_HEIGHT}px)`;
	// 默认按内容定高度（#809）：内容排开要多高就多高，最高 `cap`；还没量出来时先用 `cap`。
	const wanted = usePanelWanted(panel, collapsed ? COLLAPSED_HEIGHT : height, cap, onWantedHeight);
	const style: React.CSSProperties = collapsed
		? { height: COLLAPSED_HEIGHT }
		: height === null
			? { flex: `1 0 ${wanted}px`, maxHeight: highest, minHeight: COLLAPSED_HEIGHT }
			: { height, maxHeight: draggedHighest, minHeight: COLLAPSED_HEIGHT };
	// 「动作」页签上的个数：看着「动作」页签时由它的推送更新，没在看、任务还在执行时定时重新读。
	const actionSummary = useActionSummary(
		attempt?.task_id,
		attempt?.status === "running" && !(tab === "actions" && !collapsed) && STATUS_POLL_MS,
	).data;
	const actionsShown = actionSummary && actionSummary.total > 0 ? actionCount(actionSummary) : null;
	return (
		<section
			ref={panel}
			aria-label="底部面板"
			className="relative mt-auto flex min-h-0 flex-none flex-col border-t border-border-soft bg-surface"
			style={style}
		>
			<ResizeHandle
				label="调整底部面板高度"
				edge="top"
				size={height}
				measure={() => panel.current?.clientHeight ?? COLLAPSED_HEIGHT}
				min={COLLAPSED_HEIGHT}
				max={() => window.innerHeight * 0.7}
				onResize={(h) => {
					actions.report({ type: "panel", open: true });
					setHeight(h);
				}}
				onReset={() => {
					// 恢复默认：默认高度，展开与否回到按内容自动决定。
					actions.report({ type: "panel", open: null });
					setHeight(null);
				}}
			/>
			<Tabs
				value={tab}
				onValueChange={(value) => actions.report({ type: "tab", tab: value as PanelTab })}
				className="contents"
			>
				<div className="flex h-9 flex-none items-center border-b border-border-soft pl-1.5">
					<TabsList aria-label="底部面板" className="h-full gap-0 border-b-0 px-0">
						{TABS.map(([value, label]) => (
							<PanelTabTrigger
								key={value}
								value={value}
								label={label}
								blocked={!node && needsNode(value)}
								ref={value === "logs" ? logTab : undefined}
								count={
									value === "actions" && actionsShown !== null
										? formatMetric(actionsShown)
										: undefined
								}
								countLabel={
									value === "actions" && actionsShown !== null
										? `${TERM.action}，共 ${formatInteger(actionsShown)} 个`
										: undefined
								}
							/>
						))}
					</TabsList>
					<div className="ml-auto flex items-center gap-1.5 px-2">
						<ScopeLabel
							node={node}
							suffix={
								(node && attempt && node.attempts.length > 1
									? `（${attemptLabel(attempt.attempt)}）`
									: "") + (zoom && tab === "logs" ? " · 已按时间范围过滤" : "")
							}
							onClear={() => actions.report({ type: "select", node: null })}
						>
							{filter ? `范围：跟随筛选（${filtered} 个节点）` : "范围：全部节点"}
						</ScopeLabel>
						{node && node.attempts.length > 1 && (
							<Segmented
								label="尝试"
								value={attempt?.task_id ?? ""}
								options={node.attempts.map((a) => [a.task_id, attemptLabel(a.attempt)])}
								onChange={(taskId) => actions.report({ type: "attempt", taskId })}
							/>
						)}
						{tab === "logs" && (
							<>
								<Segmented
									label="日志时间"
									value={logTimeKind}
									options={LOG_TIME_KINDS}
									onChange={(v) => setLogTimeKind(v as LogTimeKind)}
								/>
								<Segmented
									label="日志级别"
									value={minLevel}
									options={MIN_LEVELS}
									onChange={(v) => setMinLevel(v as MinLevel)}
								/>
								{/* 收起时不读日志、也没有输入框（「/」会先展开面板）；选中节点还没有尝试时没有日志可搜。 */}
								{!collapsed && (attempt || !node) && (
									<search className="flex flex-none items-center gap-1">
										<span className="relative flex items-center">
											<SearchIcon
												aria-hidden
												className="pointer-events-none absolute left-1.5 size-3 text-fg-3"
											/>
											<Input
												ref={searchBox}
												type="text"
												value={searchText}
												onChange={(e) => setSearchText(e.target.value)}
												onKeyDown={onSearchKeyDown}
												aria-label="搜索日志（不区分大小写，在打码后的正文里匹配）"
												title={`搜索日志（${shortcutText("monitor-log-search")}）；回车下一处，Shift+回车上一处，Esc 清除并回到原处`}
												placeholder="搜索日志"
												spellCheck={false}
												autoComplete="off"
												className="h-6 w-36 py-0 pl-6 text-xs"
											/>
										</span>
										{countText !== null && (
											<output
												data-testid="log-search-count"
												className="whitespace-nowrap text-xs text-fg-3"
											>
												{countText}
											</output>
										)}
										<button
											type="button"
											aria-label="上一个匹配（Shift+回车）"
											title="上一处匹配（Shift+回车或 ↑）"
											disabled={current === null}
											onClick={() => moveMatch(-1)}
											className="grid size-5.5 place-items-center rounded-md text-fg-3 enabled:hover:bg-raised-2 enabled:hover:text-fg-1 disabled:opacity-40"
										>
											<ChevronUpIcon aria-hidden className="size-3.5" />
										</button>
										<button
											type="button"
											aria-label="下一个匹配（回车）"
											title="下一处匹配（回车或 ↓）"
											disabled={current === null}
											onClick={() => moveMatch(1)}
											className="grid size-5.5 place-items-center rounded-md text-fg-3 enabled:hover:bg-raised-2 enabled:hover:text-fg-1 disabled:opacity-40"
										>
											<ChevronDownIcon aria-hidden className="size-3.5" />
										</button>
										{searching && (
											<button
												type="button"
												aria-label="清除搜索，回到开始搜索时的位置（Esc）"
												title="清除搜索（Esc）"
												onClick={clearSearch}
												className="grid size-5.5 place-items-center rounded-md text-fg-3 hover:bg-raised-2 hover:text-fg-1"
											>
												<XIcon aria-hidden className="size-3.5" />
											</button>
										)}
									</search>
								)}
								{(attempt || !node) && (
									<a
										className={buttonVariants({ variant: "ghost", size: "icon-sm" })}
										aria-label={attempt ? "下载原始日志" : "下载合并日志"}
										title={
											attempt
												? "下载原始日志（JSONL）"
												: "下载范围内全部节点合并后的日志（JSONL，不受级别筛选影响）"
										}
										href={attempt ? taskLogDownloadPath(attempt.task_id) : mergedDownload}
										download
									>
										<DownloadIcon />
									</a>
								)}
							</>
						)}
						<Button
							variant="ghost"
							size="sm"
							onClick={() => actions.report({ type: "panel", open: collapsed })}
						>
							{collapsed ? ACTION.expand : ACTION.collapse}
						</Button>
					</div>
				</div>
				{!collapsed && (
					<TabsContent
						value={tab}
						tabIndex={-1}
						// 各页签的滚动区都预留滚动条的位置：切换页签、内容变长时宽度不跳。
						className="overflow-hidden shadow-inset-top [&_.overflow-auto]:[scrollbar-gutter:stable]"
					>
						{tab === "logs" &&
							(attempt ? (
								<TaskLogsTab
									key={attempt.task_id}
									attempt={attempt}
									logs={searching ? searchTaskLogs : taskLogs}
									moment={searching ? null : scope.locate}
									filtered={levelFiltered || searching}
									timeKind={logTimeKind}
									day={run.started_at}
									mark={searching ? grep : undefined}
									spot={spot ?? undefined}
									onFirstRow={onFirstRow}
								/>
							) : node ? (
								<Hint>{noAttempt(node)}</Hint>
							) : (
								<RunLogsTab
									key={run.id}
									run={run}
									filter={filter}
									logs={searching ? searchRunLogs : runLogs}
									filtered={levelFiltered || searching}
									timeKind={logTimeKind}
									day={run.started_at}
									onOrigin={showOrigin}
									mark={searching ? grep : undefined}
									spot={spot ?? undefined}
									onFirstRow={onFirstRow}
								/>
							))}
						{tab === "actions" &&
							(attempt && node ? (
								<ActionsTab
									key={attempt.task_id}
									node={node}
									attempt={attempt}
									day={run.started_at}
									filter={
										actionFilterOf?.taskId === attempt.task_id ? actionFilterOf.filter : NO_FILTER
									}
									onFilter={(filter) => setActionFilterOf({ taskId: attempt.task_id, filter })}
									onLocate={(at) => {
										if (!selected) return;
										actions.report({ type: "locate", node: selected, at });
										// 「动作」页签被日志换掉，焦点不留在已经消失的按钮上：交给日志页签。
										logTab.current?.focus();
									}}
								/>
							) : (
								<Hint>{node ? noAttempt(node) : "在时间线上选中一个节点，查看它的动作。"}</Hint>
							))}
						{tab === "attempts" && (
							<AttemptsTab run={run} node={node} selected={selected} filter={filter} doc={doc} />
						)}
						{tab === "io" && <IoTab node={node} attempt={attempt} doc={doc} />}
						{tab === "artifacts" &&
							(attempt ? (
								<ArtifactsTab attempt={attempt} />
							) : (
								<Hint>{node ? noAttempt(node) : "在时间线上选中一个节点，查看它的产物。"}</Hint>
							))}
					</TabsContent>
				)}
			</Tabs>
		</section>
	);
}

/**
 * 底部面板的范围：选中节点时是「范围：已选中 显示名称（节点 ID）」加上 `suffix`（第几次尝试、按时间范围过滤），
 * 放不下时只截断显示名称；没有选中节点时是 `children`（全部节点或跟随筛选）加上 `suffix`。
 */
function ScopeLabel({
	node,
	suffix,
	onClear,
	children,
}: {
	node: NodeRunView | undefined;
	suffix: string;
	onClear: () => void;
	children: ReactNode;
}) {
	if (node === undefined) {
		return (
			<span className="text-xs text-fg-3" data-testid="bp-scope">
				{children}
				{suffix}
			</span>
		);
	}
	const name = nameBeforeId(node.node_id, node.display_name);
	return (
		<span className="inline-flex h-6 max-w-96 min-w-0 items-center rounded-md border border-border bg-raised pl-2 text-xs text-fg-1">
			<span data-testid="bp-scope" className="flex min-w-0 whitespace-nowrap">
				{/* 「已选中」和图表工具栏上同一个说法（#810）：底部面板看的是选中的节点，不是图表的节点筛选。 */}
				{"范围：已选中\u00a0"}
				{name && <Truncate parts={[member("node.display_name", name)]} />}
				<span className="flex-none">
					{name && "（"}
					<MemberText field="node.id" text={node.node_id} />
					{name && "）"}
					{suffix}
				</span>
			</span>
			<button
				type="button"
				aria-label={untrustedPartsPlain([fixed`清除范围，不再只看 `, ...nodeNameParts(node)])}
				title={`清除范围（${shortcutText("monitor-deselect")}）`}
				onClick={onClear}
				className="grid size-5.5 place-items-center rounded-md text-fg-3 hover:bg-raised-2 hover:text-fg-1"
			>
				<XIcon aria-hidden className="size-3" />
			</button>
		</span>
	);
}

function Segmented({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: string;
	options: readonly (readonly [string, string])[];
	onChange: (value: string) => void;
}) {
	return (
		<fieldset aria-label={label} className="flex rounded-md border border-border p-px">
			{options.map(([v, text]) => (
				<button
					key={v}
					type="button"
					aria-pressed={value === v}
					onClick={() => onChange(v)}
					className="h-5.5 rounded-sm px-2 text-xs text-fg-2 aria-pressed:bg-raised-2 aria-pressed:text-fg-1"
				>
					{text}
				</button>
			))}
		</fieldset>
	);
}

/**
 * 日志读完了、一行也没有：面板按内容自动收起的依据。筛选了级别时不算（筛掉的是用户自己要的）；没读、还在读也不算；
 * 日志文件不在了、变短了（#721）也不算：这时没有行不是「没有日志」，面板要开着，里面说明原因。
 */
const hasNoLogs = (
	logs: LogPaging & { lines: unknown[]; loaded: boolean } & (
			| { fileProblem: unknown }
			| { fileProblemsTotal: number }
		),
	filtered: boolean,
) =>
	!filtered &&
	logs.loaded &&
	logs.lines.length === 0 &&
	!logs.hasOlder &&
	!logs.hasNewer &&
	!("fileProblem" in logs ? logs.fileProblem !== null : logs.fileProblemsTotal > 0);

function TaskLogsTab({
	attempt,
	logs,
	moment,
	filtered,
	timeKind,
	day,
	mark,
	spot,
	onFirstRow,
}: {
	attempt: AttemptView;
	logs: TaskLogs;
	/** 要在这次尝试的日志里定位的时刻；不定位时为 null。 */
	moment: LogMoment | null;
	filtered: boolean;
	timeKind: LogTimeKind;
	day: string;
	mark?: string;
	spot?: { id: unknown; key: string } | null;
	onFirstRow?: (key: string | null) => void;
}) {
	const reveal = useMemo<LogReveal<LoadedLine> | undefined>(() => {
		if (!logs.located || !moment) return undefined;
		const { at_offset, exact_seq } = logs.located;
		return {
			id: logs.located,
			at: new Date(moment.at).toISOString(),
			exact: exact_seq === null ? null : (line) => line.seq === exact_seq,
			fromMoment: (line) => line.offset >= at_offset,
		};
	}, [logs.located, moment]);
	return (
		<LogsView
			logs={logs}
			reveal={reveal}
			lineKey={seqKey}
			mark={mark}
			spot={spot}
			onFirstRow={onFirstRow}
			truncated={logs.truncated ? MESSAGE.logTruncated : null}
			fileProblem={
				logs.fileProblem === "missing"
					? MESSAGE.logFileMissing
					: logs.fileProblem === "short"
						? MESSAGE.logFileShort
						: null
			}
			filtered={filtered}
			noOutput={attempt.ended_at !== null ? "这次尝试没有日志输出。" : MESSAGE.logOutputPending}
			timeKind={timeKind}
			day={day}
		/>
	);
}

const seqKey = (line: LogLineView) => String(line.seq);

/**
 * 范围内节点的日志合并显示（#222）：没有节点筛选时是整次运行全部节点，有筛选时是筛选出的节点（#224）；
 * 每行多一列来源节点，向上滚动加载更早的（#223）；级别筛选在服务端执行，范围或级别变了重新加载。
 */
function RunLogsTab({
	run,
	filter,
	logs,
	filtered,
	timeKind,
	day,
	onOrigin,
	mark,
	spot,
	onFirstRow,
}: {
	run: RunView;
	/** 图表工作区的节点筛选；null 是全部节点。 */
	filter: ReadonlySet<string> | null;
	logs: RunLogs;
	filtered: boolean;
	timeKind: LogTimeKind;
	day: string;
	onOrigin: (line: RunLogLine) => void;
	mark?: string;
	spot?: { id: unknown; key: string } | null;
	onFirstRow?: (key: string | null) => void;
}) {
	const origin = useCallback((line: RunLogLine) => logOrigin(run, line), [run]);
	// 节点名、子流程名是成员写的：每个任务的来源各自分段，列表用固定的「、」连起来（#714）。
	const truncated = joinParts(
		logs.truncatedTasks.map((t) => logOrigin(run, t)),
		fixed`、`,
	);
	const gone = logFileProblemsNote(run, logs.fileProblems, logs.fileProblemsTotal);
	return (
		<LogsView
			logs={logs}
			lineKey={runLineKey}
			origin={origin}
			onOrigin={onOrigin}
			mark={mark}
			spot={spot}
			onFirstRow={onFirstRow}
			truncated={
				truncated.length > 0 ? (
					<>
						<UntrustedParts parts={truncated} /> 的{MESSAGE.logTruncated}
					</>
				) : null
			}
			fileProblem={gone && <UntrustedParts parts={gone} />}
			filtered={filtered}
			scoped={filter !== null}
			noOutput={run.ended_at !== null ? "这次运行没有日志输出。" : MESSAGE.logOutputPending}
			timeKind={timeKind}
			day={day}
		/>
	);
}

/** 日志页签的内容（单个任务与合并视图共用）：截断、旧行、读取失败的提示，按时间范围过滤，点一行标出时刻。 */
function LogsView<L extends LogLineView>({
	logs,
	reveal,
	lineKey,
	origin,
	onOrigin,
	mark,
	spot,
	onFirstRow,
	truncated,
	fileProblem,
	filtered,
	scoped = false,
	noOutput,
	timeKind,
	day,
}: {
	logs: LogPaging & {
		lines: L[];
		loaded: boolean;
		expired: boolean;
		error: string | null;
	};
	/** 定位到某一刻；不给时是普通的日志。 */
	reveal?: LogReveal<L>;
	lineKey: (line: L) => string;
	/** 来源节点列；不给时没有这一列。 */
	origin?: (line: L) => TextPart[];
	/** 选中这一行的来源节点；不给时来源节点名不能点。 */
	onOrigin?: (line: L) => void;
	/** 正文里要高亮的关键字（搜索时）；不给时不高亮。 */
	mark?: string;
	/** 滚到这一行并标出来（搜索跳到某一处、清除搜索回到原处）。 */
	spot?: { id: unknown; key: string } | null;
	/** 视口第一行变了时报告（搜索开始前记下来，清除后回到这里）。 */
	onFirstRow?: (key: string | null) => void;
	/** 截断提示；没有截断时为 null。合并视图里拼着节点名，调用方经 `UntrustedParts` 给。 */
	truncated: ReactNode;
	/** 日志文件不在了、变短了的说明（#721）；没有问题时为 null。有问题又没有行时，空态说的是文件的问题，不是「没有日志输出」。 */
	fileProblem: ReactNode;
	/** 筛选了级别：没有日志时，说明文字是没有符合条件的日志。面板要不要自动收起不在这里判断，见 `hasNoLogs`。 */
	filtered: boolean;
	/** 只看筛选出的节点：这些节点里没有日志时，说明文字也是没有符合条件的日志。 */
	scoped?: boolean;
	/** 没有任何日志时的说明。 */
	noOutput: string;
	/** 时间列显示哪一种时间；定位和按时间范围过滤始终用控制面时间。 */
	timeKind: LogTimeKind;
	/** 运行开始的时刻：时间列要不要带日期按它那一天判断。 */
	day: string;
}) {
	const zoom = useMonitor((s) => s.zoom);
	const marker = useMonitor((s) => s.marker);
	const actions = useMonitorActions();
	const [markedKey, setMarkedKey] = useState<string | null>(null);
	// 按时间范围过滤只看控制面时间（时间线是按它画的）；没有控制面时间的行不在任何范围里。
	const lines = useMemo(
		() =>
			zoom
				? logs.lines.filter((l) => {
						if (l.time === null) return false;
						const t = Date.parse(l.time);
						return t >= zoom.start && t <= zoom.end;
					})
				: logs.lines,
		[logs.lines, zoom],
	);
	const unlocatable = useMemo(() => logs.lines.filter((l) => l.time === null).length, [logs.lines]);
	// 标记被别处清除（或换了标记）时取消行的高亮。
	const marked =
		markedKey !== null &&
		marker !== null &&
		logs.lines.some(
			(l) => lineKey(l) === markedKey && l.time !== null && Date.parse(l.time) === marker,
		)
			? markedKey
			: null;

	if (!logs.loaded) return <Hint>{MESSAGE.loading}</Hint>;
	return (
		<div className="flex h-full flex-col">
			{truncated && (
				<p className="m-0 flex-none border-b border-border-soft px-3 py-1 text-xs text-warn-fg">
					{truncated}
				</p>
			)}
			{fileProblem && (
				// `<output>` 的隐含角色就是 status：实时流晚到时读屏会念（biome 的 a11y 规则要求用它，不写 role 属性）。
				<output
					data-testid="logs-file-problem"
					className="m-0 block flex-none border-b border-border-soft px-3 py-1 text-xs text-warn-fg"
				>
					{fileProblem}
				</output>
			)}
			{unlocatable > 0 && (
				<p
					data-testid="logs-unlocatable"
					className="m-0 flex-none border-b border-border-soft px-3 py-1 text-xs text-fg-3"
				>
					{logs.hasOlder ? "已加载的日志里有" : "有"} {unlocatable}{" "}
					行日志没有记录控制面时间（升级之前写入的日志只有 Agent
					时间）：这些行不能在时间轴上定位，按时间范围过滤时也不显示。
				</p>
			)}
			{logs.error && (
				<p role="alert" className="m-0 flex-none px-3 py-1 text-xs text-danger-fg">
					读取日志失败：
					<UntrustedText text={logs.error} mode="text" />
				</p>
			)}
			{lines.length === 0 && !logs.hasOlder && !logs.hasNewer ? (
				<Hint>
					{logs.expired
						? MESSAGE.logsExpired
						: filtered || scoped || zoom
							? `${MESSAGE.noMatch("日志")}。`
							: fileProblem
								? MESSAGE.logFileGoneEmpty
								: noOutput}
				</Hint>
			) : (
				<div className="min-h-0 flex-1">
					<LogList
						lines={lines}
						lineKey={lineKey}
						origin={origin}
						onOrigin={onOrigin}
						paging={logs}
						reveal={reveal}
						spot={spot ?? undefined}
						mark={mark}
						onFirstRow={onFirstRow}
						marked={marked}
						timeKind={timeKind}
						day={day}
						onPick={(line) => {
							if (line.time === null) return;
							const key = lineKey(line);
							const same = marked === key;
							setMarkedKey(same ? null : key);
							actions.mark(same ? null : Date.parse(line.time));
						}}
					/>
				</div>
			)}
		</div>
	);
}
