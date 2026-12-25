// #1402 切片 3 / v2 1920：编排画布套上方向 A 壳层（240 侧栏 / 64 图标轨 + 56 融合顶栏 + 内嵌圆角画布凹槽）。
// 断言各文件的结构（读源码）：画布路由在 _shell 下面、AppShell 有画布变体与顶栏插槽、
// 画布控件在顶栏里、检查器 / 大纲 / 小地图 / 抽屉相对凹槽定位、宽度上限按凹槽宽度算。
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const web = "../../";
const exists = (rel: string) => existsSync(fileURLToPath(new URL(rel, import.meta.url)));

const shell = read("./AppShell.tsx");
const shellRoute = read("../../routes/p/$project/_shell.tsx");
const editor = read("../../editor/ScenarioEditor.tsx");
const chrome = read("../../editor/EditorChrome.tsx");
const runState = read("../../editor/run-state/RunState.tsx");
const inspector = read("../../editor/inspector/Inspector.tsx");
const outline = read("../../editor/OutlinePanel.tsx");
const flow = read("../../components/canvas/FlowCanvas.tsx");
const sheet = read("../../components/ui/sheet.tsx");
const drawer = read("../../run-drawer/RunDrawer.tsx");
const panelWidth = read("../../lib/panel-width.ts");
const widthHandle = read("../../components/PanelWidthHandle.tsx");
const inspectorWidth = read("../../editor/inspector/inspector-width.tsx");
const tokens = read("../../styles/tokens.css");

describe("画布壳层（#1402 切片 3）", () => {
	it("壳层尺寸令牌：侧栏 240（收起 64）、顶栏 56、外留白 8", () => {
		expect(tokens).toContain("--shell-sidebar: 240px;");
		expect(tokens).toContain("--shell-rail: 64px;");
		expect(tokens).toContain("--shell-topbar: 56px;");
		expect(tokens).toContain("--shell-inset: 8px;");
		expect(shell).toContain("w-(--shell-sidebar)");
		expect(shell).toContain("w-(--shell-rail)");
		expect(shell).toContain("h-(--shell-topbar)");
		expect(shell).toContain("rounded-lg border border-border bg-card");
		expect(shell).not.toContain("glass-surface");
		expect(shell).toContain("max-width: 1319px");
	});

	it("AppShell 有画布变体：顶栏里留插槽，内容区是凹槽（圆角、边框、sunk、不滚动）", () => {
		expect(shell).toMatch(/variant\s*=\s*"default"/);
		expect(shell).toContain('variant === "canvas"');
		expect(shell).toContain("useCanvasTopbar");
		// 凹槽：主画板（--card 圆角 16）里沉底 --surface-inset 的不滚动画布区
		expect(shell).toMatch(/data-canvas-well[\s\S]{0,120}bg-surface-inset/);
		expect(shell).toMatch(/relative min-h-0 flex-1 overflow-hidden bg-surface-inset/);
	});

	it("画布路由在 _shell 下（/p/$project/orchestrations/$id），旧的全屏路由文件已删除", () => {
		const route = "../../routes/p/$project/_shell/orchestrations/$id.tsx";
		expect(exists(route)).toBe(true);
		expect(exists("../../routes/p/$project/orchestrations/$id.tsx")).toBe(false);
		const source = read(route);
		expect(source).toContain('createFileRoute("/p/$project/_shell/orchestrations/$id")');
		expect(shellRoute).toContain('"/p/$project/_shell/orchestrations/$id"');
		expect(shellRoute).toMatch(/variant=\{canvas \? "canvas" : "default"\}|variant="canvas"/);
		expect(source).not.toContain("fixed inset-0");
	});

	it("画布编辑器在凹槽内绝对定位，顶部控件用 portal 放进顶栏插槽", () => {
		expect(editor).toContain("useCanvasTopbar");
		expect(editor).toContain("createPortal");
		expect(editor).toMatch(
			/<div ref=\{setWell\} className="absolute inset-0 overflow-hidden bg-surface-inset">/,
		);
		expect(editor).not.toContain("fixed inset-0");
		expect(editor).not.toContain("window.innerWidth");
		expect(editor).not.toContain("window.innerHeight");
		// 横幅在凹槽顶部（不再让开 54 高的悬浮控件组）
		expect(editor).toContain("absolute top-3 left-3 z-10 flex max-w-[560px] flex-col gap-2");
	});

	it("顶栏控件组不再用悬浮绝对定位（它们在顶栏里排成一行）", () => {
		const left = chrome.slice(
			chrome.indexOf("export function EditorTopLeft"),
			chrome.indexOf("export function ModeSegmented"),
		);
		expect(left).not.toContain("floatGroupClass");
		expect(left).not.toMatch(/top-3|left-3|absolute/);
		const right = chrome.slice(
			chrome.indexOf("export function EditorTopRight"),
			chrome.indexOf("export function EditorDockTools"),
		);
		expect(right).not.toContain("floatGroupClass");
		expect(right).not.toMatch(/top-3|right-3|absolute/);
		const runRight = runState.slice(
			runState.indexOf("export function RunTopRight"),
			runState.indexOf("export const RunStateInspector"),
		);
		expect(runRight).not.toContain("floatGroupClass");
		expect(runRight).not.toMatch(/top-3|right-3|absolute/);
	});

	it("检查器、大纲、小地图相对凹槽定位（12 留白），不再让开 60 顶栏（top-15.5）", () => {
		// 切片 5：检查器固定 400×780（top-3 加 height 回退），小地图由凹槽左下的位置槽定位（left-3 / FLOAT_GAP）。
		expect(inspector).toContain("bg-popover absolute top-3 right-3 z-10");
		expect(inspector).toContain("rounded-xl");
		expect(inspector).not.toContain("top-15.5");
		expect(inspector).not.toContain("glass-surface");
		expect(runState).toContain("bg-popover absolute top-3 right-3 z-10");
		expect(runState).not.toContain("top-15.5");
		expect(runState).not.toContain("glass-surface");
		expect(outline).toContain("absolute top-3 bottom-36 left-3 z-10");
		expect(outline).not.toContain("top-15.5");
		expect(flow).toContain("absolute left-3 z-10");
		expect(flow).toContain("FLOAT_GAP");
		expect(flow).not.toContain("mb-3.5! ml-3!");
	});

	it("运行抽屉装在凹槽里：Sheet 支持 container（absolute 定位），RunDrawer 接收 container", () => {
		expect(sheet).toContain("container");
		expect(sheet).toMatch(/contained \? "absolute" : "fixed"|absolute inset-0/);
		expect(drawer).toContain("container?: HTMLElement | null");
		expect(drawer).toMatch(
			/<Sheet open=\{open\} onOpenChange=\{onOpenChange\} container=\{container\}>/,
		);
		const drawerJsx = editor.slice(editor.indexOf("<RunDrawer"));
		expect(drawerJsx).toMatch(/container=\{well\}/);
		expect(drawerJsx).toMatch(/availableWidth=\{wellWidth\}/);
	});

	it("面板宽度上限按凹槽宽度算（不是窗口宽度）", () => {
		expect(panelWidth).toContain("availableWidth");
		expect(panelWidth).toMatch(/availableWidth \?\? window\.innerWidth/);
		expect(widthHandle).toContain("availableWidth");
		expect(inspectorWidth).toContain("CanvasWidthContext");
		expect(inspectorWidth).toMatch(
			/usePanelWidth\(\s*INSPECTOR_MIN_WIDTH,\s*INSPECTOR_CANVAS_RESERVE,\s*availableWidth \?\? contextWidth,\s*INSPECTOR_SIZE\.width,?\s*\)/,
		);
		expect(inspectorWidth).toContain("useContext(CanvasWidthContext)");
		expect(editor).toContain("ResizeObserver");
	});
	void web;
});
