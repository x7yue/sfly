import {
	domainKey,
	type SessionGrants as Grants,
	type SessionGrantsView,
	sessionsApi,
} from "@sfly/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { UntrustedText } from "#/components/untrusted-text";
import { callApi } from "#/lib/api";
import { SESSION } from "#/lib/copy";
import { errorText } from "#/lib/format";
import { Button } from "@/components/ui/button";
import { FormAlert } from "@/components/ui/form-field";
import { grantsOf, SessionGrantsFields } from "./SessionGrantsFields";

type Kind = keyof Grants;

/** 一次改动：勾上或去掉一类里的一项。 */
interface GrantChange {
	kind: Kind;
	item: string;
	add: boolean;
}

/** 在 `grants` 上做这次改动（请求在路上时显示要改成的样子）。 */
function applied(grants: Grants, change: GrantChange): Grants {
	const list = grants[change.kind];
	const next = change.add
		? list.includes(change.item)
			? list
			: [...list, change.item]
		: list.filter((v) => v !== change.item);
	return { ...grants, [change.kind]: next };
}

/** 新旧两份勾选之间点的是哪一项（一次只改一项）；没有变化是 undefined。 */
function changeBetween(before: Grants, after: Grants): GrantChange | undefined {
	for (const kind of ["scenarios", "agents", "feishu_bots"] as const) {
		const added = after[kind].find((v) => !before[kind].includes(v));
		if (added !== undefined) return { kind, item: added, add: true };
		const removed = before[kind].find((v) => !after[kind].includes(v));
		if (removed !== undefined) return { kind, item: removed, add: false };
	}
	return undefined;
}

/**
 * 会话页的勾选（#495）：可以改的场景、可以用的 Agent、可以发消息的飞书机器人，候选取会话所属的项目。
 *
 * - **点一项就是改这一项**：勾上用 `POST /sessions/:id/grants/add`，去掉用 `…/remove`（这一项在请求体里），服务端只改这一项，
 *   别的不动。页面不替别的项表态，别处（另一个标签页、另一个人）刚撤掉的不会被这里旧的清单加回来。改成之后用返回的会话视图更新
 *   显示，别处的改动随之出现。保存期间整个清单不能点（界面整洁，正确性在服务端）。
 * - 会话在做时显示的勾选：首次加载的会话详情里的那份（服务端读出来的），之后每次改成用返回的那份，回到这个标签页时重新读。
 * - **结束摘要**：只有「知道会话已结束之后才发起的读取」拿到的那份才叫结束摘要（结束之后勾选不再变，改和结束锁同一行）。
 *   打开页面时会话就已结束的，首次加载的详情就是结束之后读的，直接用；页面开着时结束的，结束之后另读一次：正在读写「正在读取」、
 *   读失败写原因和「重试」，都不列清单。不拿旧的那份当结束摘要。
 * - 只有发起人能改：页面不猜，别人点了是 403，原因写在下面，显示回到原来的样子（和「联调时可以使用项目密钥」一样）。
 */
export function SessionGrants({
	id,
	project,
	value,
	ended,
	endedAtOpen: endedAtOpenProp,
}: {
	id: string;
	project: string;
	/** 首次加载的会话详情里的勾选。 */
	value: SessionGrantsView;
	ended: boolean;
	/**
	 * 打开页面时会话是不是已经结束了。会话页在会话结束时把勾选从收起的摘要里挪出来（#1083），这个组件会重新挂上，
	 * 自己记的「挂上时结束了没有」就不准了，所以由页面给；不给时按挂上的那一刻算。
	 */
	endedAtOpen?: boolean;
}) {
	// 打开页面时会话是不是已经结束了：是的话首次加载的详情就是结束之后读的，直接算结束摘要。
	const endedAtMount = useRef(ended).current;
	const endedAtOpen = endedAtOpenProp ?? endedAtMount;
	if (ended) {
		return endedAtOpen ? <EndedSummary grants={value} /> : <EndedSummaryAfterEnd id={id} />;
	}
	return <ActiveGrants id={id} project={project} value={value} />;
}

const grantsKey = (id: string) => ["session-grants", id] as const;

/**
 * 会话在做时的勾选：首次加载的详情是服务端读出来的那份（不是猜的），拿来当这个查询的起点；回到这个标签页时重新读，改成之后用返回的那份。
 * 勾选本身和收起时的一行摘要（`GrantsSummary`，#1083）读同一份。
 */
export function useSessionGrantsView(id: string, value: SessionGrantsView): SessionGrantsView {
	return useQuery({
		queryKey: grantsKey(id),
		queryFn: async () => (await callApi(sessionsApi.get, { params: { id }, query: {} })).grants,
		initialData: value,
		refetchOnWindowFocus: true,
	}).data;
}

function ActiveGrants({
	id,
	project,
	value,
}: {
	id: string;
	project: string;
	value: SessionGrantsView;
}) {
	const client = useQueryClient();
	const queryKey = grantsKey(id);
	const view = useSessionGrantsView(id, value);
	const update = useMutation({
		mutationFn: (change: GrantChange) =>
			callApi(change.add ? sessionsApi.grantAdd : sessionsApi.grantRemove, {
				params: { id },
				body: { kind: change.kind, item: change.item },
			}),
		onSuccess: (session) => {
			client.setQueryData(queryKey, session.grants);
			void client.invalidateQueries({ queryKey: domainKey(sessionsApi.get) });
		},
	});
	const shownGrants = update.isPending ? applied(grantsOf(view), update.variables) : grantsOf(view);
	return (
		<div data-testid="session-grants" className="mb-4 flex flex-col gap-1.5">
			<SessionGrantsFields
				project={project}
				value={shownGrants}
				named={view.scenarios}
				disabled={update.isPending}
				onChange={(next) => {
					const change = changeBetween(shownGrants, next);
					if (change) update.mutate(change);
				}}
			/>
			{update.isError && (
				<FormAlert>{`${SESSION.grants.updateFailed}：${errorText(update.error)}`}</FormAlert>
			)}
		</div>
	);
}

/** 页面开着时会话结束了：结束之后另读一次，读到的才是结束摘要。 */
function EndedSummaryAfterEnd({ id }: { id: string }) {
	const final = useQuery({
		// 和会话在做时的查询分开：这里只要结束之后发起的读取，不要之前缓存的那份。
		queryKey: ["session-grants-final", id],
		queryFn: async () => (await callApi(sessionsApi.get, { params: { id }, query: {} })).grants,
		retry: false,
		refetchOnWindowFocus: false,
	});
	if (final.isPending) {
		return (
			<p data-testid="session-grants" className="m-0 mb-4 text-xs text-fg-3">
				{SESSION.grants.endedLoading}
			</p>
		);
	}
	if (final.isError) {
		return (
			<div data-testid="session-grants" className="mb-4 flex flex-col items-start gap-1">
				<FormAlert>{SESSION.grants.endedFailed(errorText(final.error))}</FormAlert>
				<Button type="button" variant="ghost" size="sm" onClick={() => void final.refetch()}>
					{SESSION.grants.retry}
				</Button>
			</div>
		);
	}
	return <EndedSummary grants={final.data} />;
}

function EndedSummary({ grants }: { grants: SessionGrantsView }) {
	return (
		<div data-testid="session-grants" className="mb-4 flex flex-col gap-1 text-xs text-fg-3">
			<span>{SESSION.grants.ended}</span>
			<EndedLine label={SESSION.grants.scenarios} names={grants.scenarios.map((s) => s.name)} />
			<EndedLine label={SESSION.grants.agents} names={grants.agents} />
			<EndedLine label={SESSION.grants.bots} names={grants.feishu_bots} />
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
