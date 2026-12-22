/**
 * Toast 的停留计时（docs/design/iris/M4-spec/SPEC.md 的 5.7 / 6.2 / 6.3）：
 * 出现 200ms（translateY 8px → 0），停留 2200ms，离场 150ms；hover 暂停计时；减少动效时不做位移、停留 4s。
 * 这里只有纯状态机，不碰 DOM：组件把 hover 的 enter/leave 和计时到点转给它，测试用假时钟推进。
 * 同屏 1 条：新条替换旧条（replace 从「出现」重新计时）。
 */
export const TOAST_HOLD_MS = 2200;
export const TOAST_HOLD_REDUCED_MS = 4000;
export const TOAST_EXIT_MS = 150;
export const TOAST_ENTER_MS = 200;
export const TOAST_SLIDE_PX = 8;

export type ToastPhase = "hidden" | "entering" | "holding" | "exiting";
export type ToastEvent =
	| { type: "show"; reducedMotion?: boolean }
	| { type: "hover-in" }
	| { type: "hover-out" }
	| { type: "hold-elapsed" }
	| { type: "exit-done" };

export interface ToastState {
	phase: ToastPhase;
	reducedMotion: boolean;
	hovered: boolean;
	/** 停留还剩多少毫秒；暂停时保留剩余值，恢复后继续扣。 */
	remaining: number;
}

export const TOAST_IDLE: ToastState = {
	phase: "hidden",
	reducedMotion: false,
	hovered: false,
	remaining: 0,
};

export function toastHoldMs(reducedMotion: boolean): number {
	return reducedMotion ? TOAST_HOLD_REDUCED_MS : TOAST_HOLD_MS;
}

export function toastReducer(state: ToastState, event: ToastEvent): ToastState {
	switch (event.type) {
		case "show": {
			const reducedMotion = event.reducedMotion ?? false;
			return {
				phase: "holding",
				reducedMotion,
				hovered: false,
				remaining: toastHoldMs(reducedMotion),
			};
		}
		case "hover-in":
			if (state.phase !== "holding" && state.phase !== "entering") return state;
			return { ...state, hovered: true };
		case "hover-out":
			if (!state.hovered) return state;
			return { ...state, hovered: false };
		case "hold-elapsed":
			if (state.phase !== "holding" || state.hovered) return state;
			return { ...state, phase: "exiting", remaining: 0 };
		case "exit-done":
			if (state.phase !== "exiting") return state;
			return TOAST_IDLE;
	}
}

/** 计时正在走（没暂停、还在停留）时，下一次扣掉多少毫秒才会离场。 */
export function toastActive(state: ToastState): boolean {
	return state.phase === "holding" && !state.hovered;
}
