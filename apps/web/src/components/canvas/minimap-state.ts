import { useState, useSyncExternalStore } from "react";

/** 编排画布的小地图是否打开：保存在 localStorage，刷新后保持；没有存过时收起（#820）。 */
const STORAGE_KEY = "sfly.canvas.minimap";
const listeners = new Set<() => void>();

const read = () => window.localStorage.getItem(STORAGE_KEY) === "1";

function toggleRemembered() {
	window.localStorage.setItem(STORAGE_KEY, read() ? "0" : "1");
	for (const l of listeners) l();
}

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => listeners.delete(listener);
};

/**
 * 小地图开不开和开关它的函数。打开画布时默认收起；`remember` 时开关记在本机，场景画布的编辑和运行状态共用这一份，
 * 否则只在这一次打开的画布里有效（版本对比的窄画布，不改也不读本机记下的）。
 */
export function useMinimap(remember: boolean): [boolean, () => void] {
	const remembered = useSyncExternalStore(subscribe, read, () => false);
	const [local, setLocal] = useState(false);
	return remember ? [remembered, toggleRemembered] : [local, () => setLocal((m) => !m)];
}
