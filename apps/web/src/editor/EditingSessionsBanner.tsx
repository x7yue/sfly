import type { SessionRef } from "@sfly/schema";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { UsersIcon } from "lucide-react";
import { Fragment } from "react";
import { SESSION } from "#/lib/copy";
import { INLINE_LINK } from "#/lib/inline-link";
import { useProject } from "#/lib/project";
import { Banner } from "#/versions/DraftBanner";
import { Truncate } from "@/components/ui/truncate";

/**
 * 画布顶部的「谁正在改这个场景」（#495，取代已删的在线编辑者）：「会话「A」、「B」可以改这个场景……」，每个标题链到那个会话。
 * 名单是场景视图的 `editing_sessions`：没结束、能写这个场景的会话（场景是它建的，或在它的勾选里），最近活动在前，控制面从库里算，
 * 不看请求里的任何东西；会话结束之后下一次读场景就不在了。没有时什么也不显示。
 * 会话的标题是第一句话，别人写的文字：每个最宽 14rem，放不下的截断，悬停给全文（和「经 会话「…」」同样处理）。
 */
export function EditingSessionsBanner({ sessions }: { sessions: readonly SessionRef[] }) {
	// 能改这个场景的会话都在场景所在的项目里（页面所在的项目，编辑器已经核对过）。
	const project = useProject();
	if (sessions.length === 0) return null;
	return (
		<Banner>
			<UsersIcon />
			<span data-testid="editing-sessions">
				{SESSION.editing.prefix}
				{sessions.map((session, i) => (
					<Fragment key={session.id}>
						{i > 0 && SESSION.editing.separator}「
						<Truncate
							untrusted
							render={
								<Link
									to="/p/$project/sessions/$id"
									params={{ project, id: session.id }}
									aria-description={SESSION.via.open}
									className={cn(INLINE_LINK, "inline-block max-w-56 align-bottom")}
								/>
							}
						>
							{session.title}
						</Truncate>
						」
					</Fragment>
				))}
				{SESSION.editing.suffix}
			</span>
		</Banner>
	);
}
