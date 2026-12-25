/**
 * 浮层（弹窗、菜单、弹出层、提示）共用的外观与进出场（docs/design/iris/M4-spec/SPEC.md 的 5.3 / 6.2）。
 *
 * 进出场用 Base UI 的 `data-starting-style` / `data-ending-style` 加 CSS 过渡，不用关键帧：过渡可以中途反向，
 * 刚打开就关闭时从当前的透明度退回去，不会先跳到完全显示再淡出。
 * 菜单从触发器原点展开：−6px（--menu-shift）+ scale .98 → 1（--palette-scale），200ms ease-out-strong；关闭 150ms 只淡出。
 * 减少动效时 degrade.css 把位移与缩放清掉。
 */
export const POPUP_MOTION =
	"transition-[opacity,scale,translate] duration-(--dur-3) ease-out-strong data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--dur-1) motion-safe:data-starting-style:scale-98 motion-safe:data-starting-style:translate-y-(--menu-shift) motion-safe:data-ending-style:scale-98";

/** 弹窗进出场：只淡入淡出加轻微缩放，不带位移。 */
export const DIALOG_MOTION =
	"transition-[opacity,scale] duration-(--dur-3) ease-out-strong data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--dur-1) motion-safe:data-starting-style:scale-98 motion-safe:data-ending-style:scale-98";

/** 遮罩：只淡入淡出。 */
export const BACKDROP_MOTION =
	"transition-opacity duration-(--dur-3) ease-out data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--dur-1)";

/**
 * 菜单、弹出层、Toast、Modal 的面板：玻璃 glass-72 + blur 20 + glass-border + 内高光（app.css / degrade.css 的 .border border-border bg-popover），
 * 圆角 r-lg 12，浮起阴影 shadow-menu。
 */
export const MENU_SURFACE = "border border-border bg-popover rounded-lg text-foreground shadow-menu outline-none";
