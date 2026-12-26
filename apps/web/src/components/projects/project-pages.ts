import { PAGE } from "#/lib/copy";
import { hasScope, useProjectScopes } from "#/lib/project";
import {
	type IconComponent,
	LockKeyholeIcon,
	SettingsIcon,
	TicketIcon,
} from "@/components/ui/icon";

/** 项目自己的几张管理页（#1076）：项目切换菜单和命令面板都从这里列，项目令牌、项目密钥只给有「管理」范围的人（连读都要它）。 */
export interface ProjectPage {
	to: "/p/$project/settings" | "/p/$project/tokens" | "/p/$project/secrets";
	label: string;
	icon: IconComponent;
	/** 要「管理」范围才列出。 */
	manage: boolean;
}

const PROJECT_PAGES: readonly ProjectPage[] = [
	{ to: "/p/$project/settings", label: PAGE.projectSettings, icon: SettingsIcon, manage: false },
	{ to: "/p/$project/tokens", label: PAGE.projectTokens, icon: TicketIcon, manage: true },
	{ to: "/p/$project/secrets", label: PAGE.projectSecrets, icon: LockKeyholeIcon, manage: true },
];

/** 当前用户在 `project` 里能进的项目管理页；还不知道他在不在这个项目里（没读到、不是成员）时一个也不列。 */
export function useProjectPages(project?: string): readonly ProjectPage[] {
	const scopes = useProjectScopes(project);
	if (!scopes.known) return [];
	const manage = hasScope(scopes, "manage");
	return PROJECT_PAGES.filter((page) => !page.manage || manage);
}
