import { useNavigate } from "@tanstack/react-router";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useFocusRecovery } from "#/components/focus-recovery";
import { ShortcutListener, ShortcutsDialog, useShortcut } from "#/components/shortcuts";
import { useProject } from "#/lib/project";
import { RunDrawer } from "#/run-drawer/RunDrawer";
import { NewScenarioDialog } from "#/scenarios/dialogs";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CommandPalette } from "./CommandPalette";
import { ALL_NAV_ITEMS, type NavItem, navLink } from "./navigation";
import { toggleSidebar } from "./sidebar-state";

/**
 * 全局浮层分两类（#499）：
 * - **和项目无关的**挂在根路由（{@link GlobalOverlays}）：命令面板、快捷键面板、通知容器、快捷键监听。外壳页和全屏页、
 *   项目下和不在项目下的页面都能用。
 * - **持有项目数据的**挂在 `/p/<项目>` 这一层、以项目为键的边界里面（{@link ProjectOverlays}）：新建场景弹窗、运行抽屉
 *   （命令面板的「运行场景」）。它们提交时用地址里的项目、存的是这个项目里的场景，所以换了项目（切换、浏览器后退）随边界整个卸载，
 *   不会把上一个项目的输入、目标带到另一个项目。挂载时把打开它们的入口登记到根上，命令面板和页面经 `useOverlays()` 打开；
 *   不在项目下的页面（开发文档、个人令牌）没有这两个入口。
 * 同一时间只打开一个；弹窗（Base UI Dialog）负责锁定焦点、Esc 关闭，并在关闭后把焦点还给打开前的元素；
 * 焦点所在的元素被移走（归档、删除列表项）时由 useFocusRecovery 交给相邻的一项。
 */
export type Overlay = "command-palette" | "run-scenario" | "shortcuts";

/** 要运行的场景（命令面板的「运行场景」打开运行抽屉）。 */
export interface RunTarget {
	id: string;
	name: string;
	description: string;
}

/** 项目里的浮层的入口（{@link ProjectOverlays} 挂载时登记）。 */
export interface ProjectOverlayApi {
	newScenario: () => void;
	runScenario: (target: RunTarget) => void;
}

interface OverlayApi {
	current: Overlay | null;
	open: (overlay: Overlay) => void;
	close: () => void;
	/** 新建场景、运行某个场景：只在项目下的页面有（不在项目下为 null）。 */
	project: ProjectOverlayApi | null;
}

const OverlayContext = createContext<OverlayApi | null>(null);
const RegisterContext = createContext<((api: ProjectOverlayApi | null) => void) | null>(null);

export function useOverlays(): OverlayApi {
	const api = useContext(OverlayContext);
	if (!api) throw new Error("useOverlays 必须在 GlobalOverlays 里使用");
	return api;
}

export function GlobalOverlays({ children }: { children: React.ReactNode }) {
	const [current, setCurrent] = useState<Overlay | null>(null);
	const [project, setProject] = useState<ProjectOverlayApi | null>(null);
	// 关闭的函数不随渲染变化：项目浮层按它登记入口，变了会反复登记。
	const close = useCallback(() => setCurrent(null), []);
	const api = useMemo<OverlayApi>(
		() => ({ current, open: setCurrent, close, project }),
		[current, close, project],
	);
	const toggle = (overlay: Overlay) => setCurrent((c) => (c === overlay ? null : overlay));
	const setOpen = (overlay: Overlay) => (open: boolean) => setCurrent(open ? overlay : null);

	useFocusRecovery();
	useShortcut("command-palette", () => toggle("command-palette"));
	useShortcut("shortcuts-help", () => toggle("shortcuts"));
	useShortcut("toggle-sidebar", toggleSidebar);

	return (
		<RegisterContext.Provider value={setProject}>
			<OverlayContext.Provider value={api}>
				<TooltipProvider delay={400}>
					{children}
					{ALL_NAV_ITEMS.map((item) => (
						<NavShortcut key={item.to} item={item} />
					))}
					<ShortcutListener />
					<CommandPalette
						open={current === "command-palette" || current === "run-scenario"}
						onOpenChange={setOpen("command-palette")}
						scope={current === "run-scenario" ? "run-scenario" : null}
						openOverlay={setCurrent}
						projectOverlays={project}
					/>
					<ShortcutsDialog open={current === "shortcuts"} onOpenChange={setOpen("shortcuts")} />
					<Toaster />
				</TooltipProvider>
			</OverlayContext.Provider>
		</RegisterContext.Provider>
	);
}

/**
 * 项目里的浮层：新建场景弹窗和运行抽屉，状态（开没开、要运行的场景）都在这里。放在 `/p/<项目>` 以项目为键的边界里面，
 * 和页面一起挂载、一起卸载；挂载时把入口登记到根上，卸载时撤掉。
 */
export function ProjectOverlays() {
	const project = useProject();
	const register = useContext(RegisterContext);
	const { close } = useOverlays();
	const navigate = useNavigate();
	const [creating, setCreating] = useState(false);
	const [runTarget, setRunTarget] = useState<RunTarget | null>(null);
	const [running, setRunning] = useState(false);
	useEffect(() => {
		if (!register) return;
		register({
			newScenario: () => {
				close();
				setCreating(true);
			},
			runScenario: (target) => {
				close();
				setRunTarget(target);
				setRunning(true);
			},
		});
		return () => register(null);
	}, [register, close]);
	useShortcut("new-scenario", () => {
		close();
		setCreating(true);
	});
	return (
		<>
			{runTarget && (
				<RunDrawer
					open={running}
					onOpenChange={setRunning}
					orchestrationId={runTarget.id}
					name={runTarget.name}
					description={runTarget.description}
					onLocate={(node) =>
						navigate({
							to: "/p/$project/orchestrations/$id",
							params: { project, id: runTarget.id },
							search: { node },
						})
					}
				/>
			)}
			<NewScenarioDialog open={creating} onOpenChange={setCreating} />
		</>
	);
}

function NavShortcut({ item }: { item: NavItem }) {
	const navigate = useNavigate();
	const project = useProject();
	useShortcut(item.shortcut, () => navigate(navLink(item, project)));
	return null;
}
