import { createContext, useContext } from "react";
import { INSPECTOR_CANVAS_RESERVE, INSPECTOR_SIZE } from "#/components/canvas/geometry";
import { PanelWidthHandle } from "#/components/PanelWidthHandle";
import { ACTION } from "#/lib/copy";
import { INSPECTOR_MIN_WIDTH, usePanelWidth } from "#/lib/panel-width";

/**
 * 检查器所在画布凹槽的宽度（ScenarioEditor 量出来给下来）：宽度上限按凹槽算，不按窗口。
 * 没有提供（凹槽还没量到）时退回窗口宽度。
 */
export const CanvasWidthContext = createContext<number | undefined>(undefined);

/**
 * 检查器当前的宽度。上限同时要给画布的工具条和小地图留位置（geometry.ts 的 INSPECTOR_CANVAS_RESERVE），
 * 拖得再宽也不会把画布挤到放不下它们。编辑与运行状态两种检查器共用。
 */
export const useInspectorWidth = (availableWidth?: number) => {
	const contextWidth = useContext(CanvasWidthContext);
	return usePanelWidth(
		INSPECTOR_MIN_WIDTH,
		INSPECTOR_CANVAS_RESERVE,
		availableWidth ?? contextWidth,
		INSPECTOR_SIZE.width,
	);
};

export const InspectorWidthHandle = () => (
	<PanelWidthHandle
		label={ACTION.resizeInspector}
		reserve={INSPECTOR_CANVAS_RESERVE}
		availableWidth={useContext(CanvasWidthContext)}
		defaultWidth={INSPECTOR_SIZE.width}
	/>
);
