import {
	agentsApi,
	feishuBotsApi,
	orchestrationsApi,
	type SessionGrants,
	type SessionGrantsView,
} from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { apiQuery } from "#/lib/api";
import { SESSION } from "#/lib/copy";
import { errorText } from "#/lib/format";
import { type GrantOption, GrantPicker } from "./GrantPicker";

/** 什么都没勾选。 */
export const NO_GRANTS: SessionGrants = { scenarios: [], agents: [], feishu_bots: [] };

/** 有没有勾选任何东西。 */
export function hasGrants(grants: SessionGrants): boolean {
	return grants.scenarios.length + grants.agents.length + grants.feishu_bots.length > 0;
}

/** 会话视图里的勾选（场景带名字）换成提交的样子（场景 ID）。 */
export function grantsOf(view: SessionGrantsView): SessionGrants {
	return {
		scenarios: view.scenarios.map((s) => s.id),
		agents: view.agents,
		feishu_bots: view.feishu_bots,
	};
}

/**
 * 三类可以勾选的东西：`project` 里没有归档的场景、Agent、飞书机器人（已有的会话按它所属的项目，新建会话按当前项目）。
 * `named` 是会话视图里已勾选的场景的名字：清单还没读到、或者场景已经归档时，已勾选的照样显示名字。
 * 读不到的那一类给出原因（`errors`），不当作空清单。
 */
function useGrantOptions(project: string, named: readonly { id: string; name: string }[]) {
	const scenarios = useQuery(apiQuery(orchestrationsApi.list, { params: { project }, query: {} }));
	const agents = useQuery(apiQuery(agentsApi.list, { params: { project } }));
	const bots = useQuery(apiQuery(feishuBotsApi.list, { params: { project } }));
	const listed: GrantOption[] = (scenarios.data?.orchestrations ?? []).map((s) => ({
		value: s.id,
		label: s.name,
	}));
	const missing = named
		.filter((s) => !listed.some((o) => o.value === s.id))
		.map((s) => ({ value: s.id, label: s.name }));
	const failed = (query: { isError: boolean; error: unknown }) =>
		query.isError ? errorText(query.error) : undefined;
	return {
		scenarios: [...listed, ...missing],
		agents: (agents.data?.agents ?? []).map((a) => ({ value: a.name, label: a.name })),
		bots: (bots.data?.bots ?? []).map((b) => ({ value: b.name, label: b.name })),
		errors: { scenarios: failed(scenarios), agents: failed(agents), bots: failed(bots) },
	};
}

/**
 * 会话的勾选（#495）：可以改的场景、可以用的 Agent、可以发消息的飞书机器人，三个 `GrantPicker`。建会话的表单和会话页共用；
 * 改了就调用 `onChange`（整份新的勾选），提交由调用方做。
 */
export function SessionGrantsFields({
	project,
	value,
	onChange,
	named = [],
	disabled = false,
}: {
	/** 候选从哪个项目里取：会话所属的项目。 */
	project: string;
	value: SessionGrants;
	onChange: (next: SessionGrants) => void;
	named?: readonly { id: string; name: string }[];
	disabled?: boolean;
}) {
	const options = useGrantOptions(project, named);
	return (
		<div className="flex flex-col gap-2">
			<GrantPicker
				testId="grants-scenarios"
				label={SESSION.grants.scenarios}
				hint={SESSION.grants.scenariosHint}
				options={options.scenarios}
				error={options.errors.scenarios}
				selected={value.scenarios}
				disabled={disabled}
				onChange={(scenarios) => onChange({ ...value, scenarios })}
			/>
			<GrantPicker
				testId="grants-agents"
				label={SESSION.grants.agents}
				hint={SESSION.grants.agentsHint}
				options={options.agents}
				error={options.errors.agents}
				selected={value.agents}
				disabled={disabled}
				onChange={(agents) => onChange({ ...value, agents })}
			/>
			<GrantPicker
				testId="grants-bots"
				label={SESSION.grants.bots}
				hint={SESSION.grants.botsHint}
				options={options.bots}
				error={options.errors.bots}
				selected={value.feishu_bots}
				disabled={disabled}
				onChange={(feishu_bots) => onChange({ ...value, feishu_bots })}
			/>
		</div>
	);
}
