import type { RunningTaskView } from "@sfly/schema";
import { activityParts, type CurrentActivity, currentActivity } from "#/actions/current-activity";
import type { TextPart } from "#/lib/untrusted-text";

export interface SlotContent {
	activity: CurrentActivity | null;
	/** 补进格子可访问名称的说明（正在做什么）；没有内容时为 undefined。 */
	summary: TextPart[] | undefined;
}

/** 一个被占用的槽位里要写的内容：正在做什么（`currentActivity`，和节点卡片同一条规则）。 */
export function slotContent(task: RunningTaskView): SlotContent {
	const activity = currentActivity(task);
	return { activity, summary: activity ? activityParts(activity) : undefined };
}
