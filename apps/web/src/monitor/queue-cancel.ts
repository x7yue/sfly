/**
 * 02-C「取消排队」的确认弹窗文案（#1403 切片 2）：复用取消运行的确认件（CancelRunDialog 的样式与焦点规则：
 * 打开时焦点在安全的「继续排队」上），但排队中的运行没有执行中的任务，说明改写为「还没开始」。
 */
export interface QueueCancelModel {
	/** 顶栏按钮上的文字。 */
	label: string;
	title: string;
	description: string;
	/** 安全默认（打开时的焦点）：不取消。 */
	keep: string;
	/** 危险操作：确认取消排队。 */
	confirm: string;
}

export function queueCancelModel(short: string): QueueCancelModel {
	return {
		label: "取消排队",
		title: `取消排队 #${short}？`,
		description: "这次运行还在等待 Agent 槽位，取消后不会开始。",
		keep: "继续排队",
		confirm: "取消排队",
	};
}
