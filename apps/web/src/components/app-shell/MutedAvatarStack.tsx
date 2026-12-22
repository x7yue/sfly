import { projectsApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { apiQuery } from "#/lib/api";
import { cn } from "#/lib/cn";
import { memberPlain } from "#/lib/member-fields";

/** 顶栏右侧最多显示的头像数，多出来的收成「+N」。 */
const MAX_VISIBLE = 3;

/** 叠组里的头像底色 / 字色（Iris 弱化头像：不抢内容区的注意力）。 */
const TONES = [
	"bg-selection text-accent-hover",
	"bg-ok-bg text-ok",
	"bg-warn-bg text-warn",
] as const;

/**
 * 内容页顶栏右侧的成员头像叠组（D-08 默认：面包屑 + 头像叠组）：取项目成员列表的前三个，首字母 + 悬停显示显示名。
 * 还没读到、读失败或者项目里没人时什么都不画（不占位、不报错）。
 */
export function MutedAvatarStack({ project }: { project: string }) {
	const members = useQuery(apiQuery(projectsApi.listMembers, { params: { project } }));
	const list = members.data?.members ?? [];
	if (list.length === 0) return null;
	const shown = list.slice(0, MAX_VISIBLE);
	const overflow = list.length - shown.length;
	return (
		<div data-slot="avatar-stack" className="flex flex-none items-center">
			{shown.map((member, i) => (
				<span
					key={member.user_id}
					title={memberPlain("account.name", member.display_name)}
					className={cn(
						"grid size-6.5 flex-none place-items-center rounded-full text-caption font-semibold ring-2 ring-raised",
						i > 0 && "-ml-1.5",
						TONES[i % TONES.length],
					)}
				>
					{[...member.display_name][0]?.toUpperCase()}
				</span>
			))}
			{overflow > 0 && (
				<span
					title={`另有 ${overflow} 位成员`}
					className="-ml-1.5 grid size-6.5 flex-none place-items-center rounded-full bg-raised-2 text-caption font-medium text-fg-2 ring-2 ring-raised"
				>
					+{overflow}
				</span>
			)}
		</div>
	);
}
