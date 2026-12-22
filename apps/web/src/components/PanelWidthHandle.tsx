import {
	INSPECTOR_MIN_WIDTH,
	maxPanelWidth,
	setPanelWidth,
	usePanelWidth,
} from "#/lib/panel-width";
import { ResizeHandle } from "./ResizeHandle";

/**
 * 右侧面板（检查器、运行抽屉）左边缘的调宽拖动条：宽度所有场景、两种面板共用（见 `panel-width.ts`）。
 * 放在面板里（面板要是定位元素），面板自己用 `usePanelWidth(min)` 取宽度。
 */
export function PanelWidthHandle({
	label,
	min = INSPECTOR_MIN_WIDTH,
	reserve = 0,
	availableWidth,
	defaultWidth = min,
}: {
	label: string;
	min?: number;
	reserve?: number;
	/** 面板所在区域的宽度（画布凹槽）；不给时按窗口宽度算上限。 */
	availableWidth?: number;
	/** 没有保存过宽度时的默认宽度（不小于 min）。 */
	defaultWidth?: number;
}) {
	const width = usePanelWidth(min, reserve, availableWidth, defaultWidth);
	return (
		<ResizeHandle
			label={label}
			edge="left"
			size={width}
			measure={() => width}
			min={min}
			max={() => Math.max(min, maxPanelWidth(availableWidth ?? window.innerWidth, reserve))}
			onResize={setPanelWidth}
			onReset={() => setPanelWidth(null)}
		/>
	);
}
