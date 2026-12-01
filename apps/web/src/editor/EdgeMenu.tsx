import { ContextMenuItem } from "@/components/ui/context-menu";

/**
 * 连线的右键菜单（编辑模式；运行状态模式下连线没有菜单）：只有「断开连线」（链上的连线和调度连线一样）。
 * 点选连线后按 Delete 同样是断开（快捷键文字来自注册表）。
 */
export function EdgeMenu({ onDisconnect }: { onDisconnect(): void }) {
	return (
		<ContextMenuItem shortcut="canvas-delete" onClick={onDisconnect}>
			断开连线
		</ContextMenuItem>
	);
}
