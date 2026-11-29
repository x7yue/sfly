import {
	domainKey,
	type SessionGrants as Grants,
	type SessionGrantsView,
	sessionsApi,
} from "@sfly/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { UntrustedText } from "#/components/untrusted-text";
import { callApi } from "#/lib/api";
import { SESSION } from "#/lib/copy";
import { errorText } from "#/lib/format";
import { FormAlert } from "@/components/ui/form-field";
import { grantsOf, SessionGrantsFields } from "./SessionGrantsFields";

type Kind = keyof Grants;

/** 一次改动：勾上或去掉一类里的一项。 */
interface GrantChange {
	kind: Kind;
	value: string;
	add: boolean;
	/** 显示的名字（说明里用）。 */
	name: string;
}

/** 在 `grants` 上做这次改动（已经是那样的不变）。 */
function applied(grants: Grants, change: GrantChange): Grants {
	const list = grants[change.kind];
	const next = change.add
		? list.includes(change.value)
			? list
			: [...list, change.value]
		: list.filter((v) => v !== change.value);
	return { ...grants, [change.kind]: next };
}

/** 两份勾选是不是同一回事（每一类不看顺序）。 */
function sameGrants(a: Grants, b: Grants): boolean {
	return (["scenarios", "agents", "feishu_bots"] as const).every(
		(kind) => a[kind].length === b[kind].length && a[kind].every((v) => b[kind].includes(v)),
	);
}

/** 新旧两份勾选之间点的是哪一项（一次只改一项）；没有变化是 undefined。 */
function changeBetween(before: Grants, after: Grants): Omit<GrantChange, "name"> | undefined {
	for (const kind of ["scenarios", "agents", "feishu_bots"] as const) {
		const added = after[kind].find((v) => !before[kind].includes(v));
		if (added !== undefined) return { kind, value: added, add: true };
		const removed = before[kind].find((v) => !after[kind].includes(v));
		if (removed !== undefined) return { kind, value: removed, add: false };
	}
	return undefined;
}

/**
 * 会话页的勾选（#495）：可以改的场景、可以用的 Agent、可以发消息的飞书机器人，候选取会话所属的项目。
 *
 * - **改的是一项，按服务端此刻的勾选改**：点一项就是「勾上 X」或「去掉 X」，提交前先读会话现在的勾选，在它上面做这一项再整份提交
 *   （`PUT /sessions/:id/grants`）。别的标签页、别的人刚撤掉的不会被这里旧的清单重新勾回来；读到的和页面显示的不一样时，
 *   改成之后写一句「勾选刚在别处改过」，显示换成现在的样子。
 * - **一次只有一个改动在路上**：保存期间整个清单不能点，后发的不会被先发、晚到的冲掉。
 * - 勾选单独读（不跟着会话详情首次加载的那份走）：回到这个标签页时、会话结束时重新读，结束摘要是最后的样子。
 * - 只有发起人能改：页面不猜，别人点了是 403，原因写在下面，显示回到原来的样子（和「联调时可以使用项目密钥」一样）。
 *   会话已结束时只列出结束时勾选了什么，不能改。
 */
export function SessionGrants({
	id,
	project,
	value,
	ended,
}: {
	id: string;
	project: string;
	/** 会话详情首次加载时的勾选：自己的那份读到之前先显示它。 */
	value: SessionGrantsView;
	ended: boolean;
}) {
	const client = useQueryClient();
	const queryKey = ["session-grants", id] as const;
	const current = useQuery({
		queryKey,
		queryFn: async () =>
			(await callApi(sessionsApi.get, { params: { id }, query: {} })).grants as SessionGrantsView,
		placeholderData: value,
		refetchOnWindowFocus: true,
	});
	const { refetch } = current;
	// 会话结束时再读一次：结束摘要是结束那一刻的勾选，不是这个页面打开时的。
	useEffect(() => {
		if (ended) void refetch();
	}, [ended, refetch]);
	const view = current.data ?? value;
	const update = useMutation({
		mutationFn: async (change: GrantChange) => {
			const fresh = (await callApi(sessionsApi.get, { params: { id }, query: {} })).grants;
			const changedElsewhere = !sameGrants(grantsOf(fresh), grantsOf(view));
			const session = await callApi(sessionsApi.grants, {
				params: { id },
				body: applied(grantsOf(fresh), change),
			});
			return { grants: session.grants, changedElsewhere };
		},
		onSuccess: ({ grants }) => {
			client.setQueryData(queryKey, grants);
			void client.invalidateQueries({ queryKey: domainKey(sessionsApi.get) });
		},
		// 没改成（例如不是发起人）：显示回到服务端现在的样子。
		onError: () => void refetch(),
	});
	if (ended) {
		return (
			<div data-testid="session-grants" className="mb-4 flex flex-col gap-1 text-xs text-fg-3">
				<span>{SESSION.grants.ended}</span>
				<EndedLine label={SESSION.grants.scenarios} names={view.scenarios.map((s) => s.name)} />
				<EndedLine label={SESSION.grants.agents} names={view.agents} />
				<EndedLine label={SESSION.grants.bots} names={view.feishu_bots} />
			</div>
		);
	}
	const shownGrants = update.isPending ? applied(grantsOf(view), update.variables) : grantsOf(view);
	const nameOf = (kind: Kind, value: string) =>
		kind === "scenarios" ? (view.scenarios.find((s) => s.id === value)?.name ?? value) : value;
	return (
		<div data-testid="session-grants" className="mb-4 flex flex-col gap-1.5">
			<SessionGrantsFields
				project={project}
				value={shownGrants}
				named={view.scenarios}
				disabled={update.isPending}
				onChange={(next) => {
					const change = changeBetween(shownGrants, next);
					if (change) update.mutate({ ...change, name: nameOf(change.kind, change.value) });
				}}
			/>
			{update.isSuccess && update.data.changedElsewhere && (
				<output data-testid="session-grants-conflict" className="block text-xs text-fg-2">
					<UntrustedText
						text={SESSION.grants.changedElsewhere(update.variables.name, update.variables.add)}
					/>
				</output>
			)}
			{update.isError && (
				<FormAlert>{`${SESSION.grants.updateFailed}：${errorText(update.error)}`}</FormAlert>
			)}
		</div>
	);
}

function EndedLine({ label, names }: { label: string; names: readonly string[] }) {
	return (
		<span>
			{label}：
			{names.length === 0
				? SESSION.grants.none
				: names.map((name, index) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: 名字可能重复（场景同名），按顺序显示
						<span key={index}>
							{index > 0 && "、"}
							<UntrustedText text={name} />
						</span>
					))}
		</span>
	);
}
