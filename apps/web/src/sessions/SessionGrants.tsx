import {
	domainKey,
	type SessionGrants as Grants,
	type SessionGrantsView,
	sessionsApi,
} from "@sfly/schema";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { UntrustedText } from "#/components/untrusted-text";
import { apiQuery, callApi } from "#/lib/api";
import { SESSION } from "#/lib/copy";
import { errorText } from "#/lib/format";
import { FormAlert } from "@/components/ui/form-field";
import { grantsOf, SessionGrantsFields } from "./SessionGrantsFields";

/**
 * 会话页的勾选（#495）：可以改的场景、可以用的 Agent、可以发消息的飞书机器人。改一项就整份提交（`PUT /sessions/:id/grants`），
 * 改成之后把响应里的会话写进会话视图的缓存；请求在路上时显示要改成的样子。只有发起人能改：别人点了是 403，原因写在下面，
 * 显示回到原来的样子（和「联调时可以使用项目密钥」一样，不在页面上猜谁能改）。会话已结束时只列出结束时勾选了什么，不能改。
 */
export function SessionGrants({
	id,
	value,
	ended,
}: {
	id: string;
	value: SessionGrantsView;
	ended: boolean;
}) {
	const client = useQueryClient();
	const update = useMutation({
		mutationFn: (next: Grants) => callApi(sessionsApi.grants, { params: { id }, body: next }),
		onSuccess: (session) => {
			client.setQueryData(
				apiQuery(sessionsApi.get, { params: { id }, query: {} }).queryKey,
				(old) => old && { ...old, grants: session.grants },
			);
			void client.invalidateQueries({ queryKey: domainKey(sessionsApi.get) });
		},
	});
	if (ended) {
		return (
			<div data-testid="session-grants" className="mb-4 flex flex-col gap-1 text-xs text-fg-3">
				<span>{SESSION.grants.ended}</span>
				<EndedLine label={SESSION.grants.scenarios} names={value.scenarios.map((s) => s.name)} />
				<EndedLine label={SESSION.grants.agents} names={value.agents} />
				<EndedLine label={SESSION.grants.bots} names={value.feishu_bots} />
			</div>
		);
	}
	const current = grantsOf(value);
	const shown = update.isPending ? update.variables : current;
	return (
		<div data-testid="session-grants" className="mb-4 flex flex-col gap-1.5">
			<SessionGrantsFields
				value={shown}
				named={value.scenarios}
				disabled={update.isPending}
				onChange={(next) => update.mutate(next)}
			/>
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
