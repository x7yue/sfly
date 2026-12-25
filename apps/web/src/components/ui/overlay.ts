/**
 * 浮层（弹窗、菜单、弹出层、提示）共用的外观与进出场（MASTER-PLAN §0.4 / vibedesign popover-origin + 011 + 027）。
 *
 * 进出场用 Base UI 的 `data-starting-style` / `data-ending-style` 加 CSS 过渡，不用关键帧：过渡可以中途反向，
 * 刚打开就关闭时从当前的透明度退回去，不会先跳到完全显示再淡出。
 * 菜单 / 弹出层 / 提示从触发器原点展开（`origin-(--transform-origin)`，Base UI 在翻转、位移时同步更新）：
 * scale .96 → 1 + translate -8px，进场 160ms（--dur-2）ease-out-strong，出场 120ms（--dur-1）ease-in 缩回原点。
 * 减少动效时 degrade.css 把位移与缩放清掉（缩放只在 motion-safe 下生效）。
 */
export const POPUP_MOTION =
	"transition-[opacity,scale,translate] duration-(--dur-2) ease-out-strong data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--dur-1) data-ending-style:ease-in motion-safe:data-starting-style:scale-96 motion-safe:data-starting-style:translate-y-[-8px] motion-safe:data-ending-style:scale-96 motion-safe:data-ending-style:translate-y-[-8px]";

/** 弹窗进出场：只淡入淡出加轻微缩放，不带位移（scale .96 → 1，160ms 进 / 120ms 出）。 */
export const DIALOG_MOTION =
	"transition-[opacity,scale] duration-(--dur-2) ease-out-strong data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--dur-1) data-ending-style:ease-in motion-safe:data-starting-style:scale-96 motion-safe:data-ending-style:scale-96";

/** 遮罩：只淡入淡出（160ms 进 / 120ms 出）。 */
export const BACKDROP_MOTION =
	"transition-opacity duration-(--dur-2) ease-out data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--dur-1) data-ending-style:ease-in";

/**
 * 菜单、弹出层、弹窗、Toast 的面板：实体浮层底 --popover + 1px --border + 同心大圆角（菜单/弹出层 r-lg 16，弹窗 r-xl 20），
 * 浮起阴影 --shadow-menu（弹窗用 --shadow-modal）。不再有玻璃与 backdrop-filter。
 */
export const MENU_SURFACE = "border border-border bg-popover rounded-lg text-popover-foreground shadow-menu outline-none";
