/**
 * 弹窗的默认焦点（SPEC 5.8 / 7.3）：打开时焦点落在**次按钮**上（「取消」「继续运行」这类），
 * 不落在主按钮或危险按钮上——回车不会误触提交或销毁。
 *
 * 次按钮 = 底部按钮行里第一个可用的、不是 `primary` / `danger` 的按钮；没有时退回按钮行里第一个可用的按钮；
 * 再没有就交给 Base UI 的默认处理（焦点进弹窗本身）。
 */
export interface FocusCandidate {
	getAttribute(name: string): string | null;
}

/** 弹窗底部按钮行的选择器：所有启用的按钮（原生 button 与 Base UI Button 都匹配）。 */
export const DIALOG_FOOTER_BUTTONS =
	'[data-slot="dialog-footer"] [data-slot="button"]:not([disabled]):not([aria-disabled="true"])';

export interface FocusScope {
	querySelectorAll(selector: string): ArrayLike<FocusCandidate>;
}

export function pickDialogInitialFocus<T extends FocusCandidate>(
	popup: FocusScope | null,
): T | null {
	if (!popup) return null;
	const buttons = Array.from(popup.querySelectorAll(DIALOG_FOOTER_BUTTONS)) as T[];
	if (buttons.length === 0) return null;
	const secondary = buttons.find((b) => {
		const variant = b.getAttribute("data-variant");
		return variant !== "primary" && variant !== "danger";
	});
	return secondary ?? buttons[0] ?? null;
}
