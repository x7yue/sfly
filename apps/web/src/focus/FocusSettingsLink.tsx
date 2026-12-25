import { Link } from "@tanstack/react-router";
import { FOCUS } from "#/lib/copy";
import { useProject } from "#/lib/project";
import { EyeIcon } from "@/components/ui/icon";

/**
 * 去场景设置「关注项」页的链接（画布路由的 `?settings=focus`）：运行监控的概览和控制台运行块的读数区标题行右侧。
 * 场景设了关注项是「调整关注项」，没设是「设置关注项」；不知道设没设（读数读取失败）时传 null，写去哪个页面。
 */
export function FocusSettingsLink({
	orchestrationId,
	configured,
}: {
	orchestrationId: string;
	configured: boolean | null;
}) {
	const project = useProject();
	return (
		<Link
			to="/p/$project/orchestrations/$id"
			params={{ project, id: orchestrationId }}
			search={{ settings: "focus" }}
			className="inline-flex flex-none items-center gap-1.5 rounded-md text-meta text-ink-subtle hover:text-foreground"
		>
			<EyeIcon aria-hidden="true" className="size-4" />
			{FOCUS.settingsLink(configured)}
		</Link>
	);
}
