import { orchestrationsApi, runListApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCommandState } from "cmdk";
import {
	CircleStopIcon,
	CircleXIcon,
	CrosshairIcon,
	HistoryIcon,
	KeyboardIcon,
	ListFilterIcon,
	type LucideIcon,
	PanelLeftIcon,
	PauseIcon,
	PlayIcon,
	PlusIcon,
	RadioIcon,
	RotateCcwIcon,
	SaveIcon,
	SearchIcon,
	TicketIcon,
	WorkflowIcon,
} from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { Keys } from "#/components/page";
import { useProjectPages } from "#/components/projects/project-pages";
import { runShortcut, usePaletteCommands } from "#/components/shortcuts";
import { runStatusView } from "#/components/status";
import { UntrustedText } from "#/components/untrusted-text";
import { apiQuery } from "#/lib/api";
import { ACTION, PAGE } from "#/lib/copy";
import { shortId } from "#/lib/format";
import { toggleMotionPaused, useMotionPaused } from "#/lib/motion-pause";
import { useProject } from "#/lib/project";
import type { KeyLabel, PaletteShortcutId } from "#/lib/shortcuts";
import {
	Command,
	CommandDialog,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
	CommandShortcut,
} from "@/components/ui/command";
import { Kbd } from "@/components/ui/kbd";
import { ALL_NAV_ITEMS, navLink } from "./navigation";
import type { Overlay, ProjectOverlayApi } from "./overlays";
import { toggleSidebar } from "./sidebar-state";

/**
 * 命令面板（Ctrl K）：跳转页面、跳转场景、跳转到运行、运行场景、执行命令（故事 4）。
 * 分组：「当前页面」是当前页面绑定了处理函数、并在注册表里带 `palette` 的快捷键（取消运行、保存……），名称和按键
 * 都取自注册表，页面状态变了（运行结束、没有失败节点）就自动出现或消失；「跳转」来自 navigation.ts；
 * 「场景」来自场景列表（进入编排画布）；「运行」是最近的运行（进入运行监控）；「运行场景」打开该场景的运行抽屉；
 * 「命令」在下面的 commands 里登记；最后一组「项目和账号」是当前项目的管理页（按范围列，同项目切换菜单）和个人令牌（#1076），搜得到、不占默认的位置。`scope` 为 `run-scenario` 时（控制台的「运行场景」按钮）只列出「运行场景」一组。
 * 页面要加命令先在注册表登记并加 `palette`，再用 useShortcut 绑定；与页面无关的命令往 commands 里加一项，
 * 带快捷键的命令写上 shortcut，面板里会显示对应的按键。
 */
export function CommandPalette({
	open,
	onOpenChange,
	scope,
	openOverlay,
	projectOverlays,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** 只列出哪一组；null 是完整的命令面板。 */
	scope: "run-scenario" | null;
	openOverlay: (overlay: Overlay) => void;
	/** 新建场景、运行场景的入口：只在项目下的页面有（项目里的浮层登记的），不在项目下时没有这两项。 */
	projectOverlays: ProjectOverlayApi | null;
}) {
	const project = useProject();
	const all = scope === null;
	const navigate = useNavigate();
	const pageCommands = usePaletteCommands();
	// 「场景」分组只列出没有归档的场景。
	const orchestrations = useQuery({
		...apiQuery(orchestrationsApi.list, { params: { project }, query: {} }),
		enabled: open,
	});
	// 「运行」分组：最近的运行（跨场景）。
	const runs = useQuery({
		...apiQuery(runListApi.list, { params: { project }, query: { limit: RECENT_RUNS } }),
		enabled: open,
	});
	const scenarios = orchestrations.data?.orchestrations ?? [];
	const projectPages = useProjectPages(project);
	const motionPaused = useMotionPaused();

	const run = (action: () => void) => {
		onOpenChange(false);
		action();
	};

	const commands = [
		...(projectOverlays
			? [
					{
						id: "new-scenario",
						label: "新建场景",
						icon: PlusIcon,
						shortcut: "new-scenario" as const,
						perform: projectOverlays.newScenario,
					},
				]
			: []),
		{
			id: "shortcuts",
			label: "打开快捷键面板",
			icon: KeyboardIcon,
			shortcut: "shortcuts-help" as const,
			// 先关掉命令面板再打开另一个浮层，焦点仍回到打开命令面板之前的位置。
			perform: () => openOverlay("shortcuts"),
		},
		{
			id: "sidebar",
			label: "折叠 / 展开侧边栏",
			icon: PanelLeftIcon,
			shortcut: "toggle-sidebar" as const,
			perform: toggleSidebar,
		},
		{
			id: "motion",
			label: motionPaused ? "恢复动效" : "暂停动效",
			keywords: ["暂停动效", "恢复动效", "脉冲"],
			icon: motionPaused ? PlayIcon : PauseIcon,
			perform: toggleMotionPaused,
		},
	];

	return (
		<CommandDialog open={open} onOpenChange={onOpenChange}>
			<CommandRoot>
				<CommandInput
					placeholder={all ? "搜索页面、场景，或输入命令…" : "搜索要运行的场景…"}
					aria-label="命令"
				/>
				<ResultsStatus />
				<CommandList className="overscroll-contain">
					<CommandEmpty>没有匹配的结果</CommandEmpty>
					{all && pageCommands.length > 0 && (
						<CommandGroup heading="当前页面">
							{pageCommands.map((c) => {
								const Icon = PAGE_COMMAND_ICON[c.id];
								return (
									<CommandItem
										key={c.id}
										value={`page:${c.id}`}
										keywords={[c.label]}
										onSelect={() => run(() => runShortcut(c.id))}
									>
										<Icon />
										{c.label}
										<CommandShortcut>
											<Keys shortcut={c.id} />
										</CommandShortcut>
									</CommandItem>
								);
							})}
						</CommandGroup>
					)}
					{all && (
						<CommandGroup heading="跳转">
							{ALL_NAV_ITEMS.map((item) => (
								<CommandItem
									key={item.to}
									value={`nav:${item.to}`}
									keywords={[item.label]}
									onSelect={() => run(() => navigate(navLink(item, project)))}
								>
									<item.icon />
									{item.label}
									<CommandShortcut>
										<Keys shortcut={item.shortcut} />
									</CommandShortcut>
								</CommandItem>
							))}
						</CommandGroup>
					)}
					{all && scenarios.length > 0 && (
						<CommandGroup heading="场景">
							{scenarios.map((o) => (
								<CommandItem
									key={o.id}
									value={`scenario:${o.id}`}
									keywords={[o.name]}
									onSelect={() =>
										run(() =>
											navigate({
												to: "/p/$project/orchestrations/$id",
												params: { project, id: o.id },
											}),
										)
									}
								>
									<WorkflowIcon />
									<UntrustedText text={o.name} />
								</CommandItem>
							))}
						</CommandGroup>
					)}
					{all && runs.data && runs.data.runs.length > 0 && (
						<CommandGroup heading="运行">
							{runs.data.runs.map((r) => {
								const status = runStatusView(r.status, { cancelling: r.cancelling });
								return (
									<CommandItem
										key={r.id}
										value={`run:${r.id}`}
										keywords={[r.id, r.orchestration_name, r.triggered_by]}
										onSelect={() =>
											run(() =>
												navigate({ to: "/p/$project/runs/$id", params: { project, id: r.id } }),
											)
										}
									>
										<HistoryIcon />
										<span className="font-mono">{shortId(r.id)}</span>
										<UntrustedText text={r.orchestration_name} />
										<CommandShortcut>{status.label}</CommandShortcut>
									</CommandItem>
								);
							})}
						</CommandGroup>
					)}
					{projectOverlays && scenarios.length > 0 && (
						<CommandGroup heading={ACTION.runScenario}>
							{scenarios.map((o) => (
								<CommandItem
									key={o.id}
									value={`run-scenario:${o.id}`}
									keywords={[ACTION.run, o.name]}
									onSelect={() =>
										run(() =>
											projectOverlays.runScenario({
												id: o.id,
												name: o.name,
												description: o.description,
											}),
										)
									}
								>
									<PlayIcon />
									{ACTION.run}「<UntrustedText text={o.name} />」
								</CommandItem>
							))}
						</CommandGroup>
					)}
					{all && (
						<CommandGroup heading="命令">
							{commands.map((c) => (
								<CommandItem
									key={c.id}
									value={`command:${c.id}`}
									keywords={"keywords" in c ? c.keywords : [c.label]}
									onSelect={() => run(c.perform)}
								>
									<c.icon />
									{c.label}
									{c.shortcut && (
										<CommandShortcut>
											<Keys shortcut={c.shortcut} />
										</CommandShortcut>
									)}
								</CommandItem>
							))}
						</CommandGroup>
					)}
					{all && (
						<CommandGroup heading="项目和账号">
							{projectPages.map((page) => (
								<CommandItem
									key={page.to}
									value={`project-page:${page.to}`}
									keywords={[page.label]}
									onSelect={() => run(() => navigate({ to: page.to, params: { project } }))}
								>
									<page.icon />
									{page.label}
								</CommandItem>
							))}
							<CommandItem
								value="account:tokens"
								keywords={[PAGE.tokens]}
								onSelect={() => run(() => navigate({ to: "/account/tokens" }))}
							>
								<TicketIcon />
								{PAGE.tokens}
							</CommandItem>
						</CommandGroup>
					)}
				</CommandList>
				<PaletteFooter />
			</CommandRoot>
		</CommandDialog>
	);
}

const PAGE_COMMAND_ICON: Record<PaletteShortcutId, LucideIcon> = {
	"monitor-next-failure": CircleXIcon,
	"monitor-errors-only": ListFilterIcon,
	"monitor-follow-live": RadioIcon,
	"monitor-zoom-node": CrosshairIcon,
	"monitor-log-search": SearchIcon,
	"monitor-rerun": RotateCcwIcon,
	"monitor-cancel": CircleStopIcon,
	"canvas-save": SaveIcon,
	"canvas-run": PlayIcon,
};

/** 「运行」分组最多列出的最近运行数。 */
const RECENT_RUNS = 20;

/** 按名称子串匹配（cmdk 默认的模糊匹配对中文不友好）；value 只是唯一标识，名称放在 keywords。 */
const substring = (_value: string, search: string, keywords?: string[]) =>
	(keywords ?? []).join(" ").toLowerCase().includes(search.trim().toLowerCase()) ? 1 : 0;

/**
 * cmdk 首次渲染时在自己的布局副作用里选中第一项，那时 aria-selected 还没渲染，
 * aria-activedescendant 因此为空：读屏用户要按一次方向键才知道当前项。
 * 第一项渲染好后补一次「End、Home」让 cmdk 重算当前项：这两个键按位置选，
 * 方向键要从 DOM 里的当前项出发，连按会绕到最后一项。
 */
function useAnnounceCurrentItem(root: RefObject<HTMLDivElement | null>) {
	useEffect(() => {
		let frame = 0;
		let tries = 0;
		const sync = () => {
			const input = root.current?.querySelector("[cmdk-input]");
			if (!root.current?.querySelector('[cmdk-item][aria-selected="true"]')) {
				if (++tries < 30) frame = requestAnimationFrame(sync);
				return;
			}
			if (input?.getAttribute("aria-activedescendant")) return;
			for (const key of ["End", "Home"]) {
				input?.dispatchEvent(
					new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
				);
			}
		};
		frame = requestAnimationFrame(sync);
		return () => cancelAnimationFrame(frame);
	}, [root]);
}

/** CommandEmpty 是 presentation，读屏不会读出，所以结果数和「没有匹配的结果」都由这里读。 */
function ResultsStatus() {
	const search = useCommandState((state) => state.search);
	const count = useCommandState((state) => state.filtered.count);
	const [text, setText] = useState("");
	useEffect(() => {
		if (!search.trim()) {
			setText("");
			return;
		}
		const timer = setTimeout(
			() => setText(count === 0 ? "没有匹配的结果" : `${count} 条结果`),
			300,
		);
		return () => clearTimeout(timer);
	}, [search, count]);
	return <output className="sr-only">{text}</output>;
}

/** 底栏（#1400，SPEC 4.2）：高 40，上方 glass-line；左：↵ 打开 / ⌘↵ 重跑 / ⌘K 更多动作，右：结果数。 */
function PaletteFooter() {
	const count = useCommandState((state) => state.filtered.count);
	return (
		<footer className="flex h-10 flex-none items-center gap-3.5 border-t border-border px-3.5 text-[12px] leading-[16px] text-muted-foreground">
			<span className="inline-flex items-center gap-1">
				<Kbd>{"↵" as KeyLabel}</Kbd>
				打开
			</span>
			<span className="inline-flex items-center gap-1">
				<Kbd>{"⌘↵" as KeyLabel}</Kbd>
				重跑
			</span>
			<span className="inline-flex items-center gap-1">
				<Kbd>{"⌘K" as KeyLabel}</Kbd>
				更多动作
			</span>
			<span
				className="ml-auto font-mono text-[12px] leading-[16px] text-muted-foreground"
				data-testid="palette-count"
			>
				{count} 项结果
			</span>
		</footer>
	);
}

function CommandRoot({ children }: { children: React.ReactNode }) {
	const root = useRef<HTMLDivElement>(null);
	useAnnounceCurrentItem(root);
	return (
		<Command ref={root} filter={substring} loop label="命令面板">
			{children}
		</Command>
	);
}
