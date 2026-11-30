import { domainKey, sessionsApi } from "@sfly/schema";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { apiQuery, callApi } from "#/lib/api";
import { SESSION } from "#/lib/copy";
import { errorText } from "#/lib/format";
import { useProject } from "#/lib/project";
import { FormAlert } from "@/components/ui/form-field";
import { Switch } from "@/components/ui/switch";

/**
 * 会话页的「联调时可以使用项目密钥」（#497）：开关和它现在的意思（勾选与否各一句，和控制面的报错是同一个说法），下面一句写只影响之后触发的运行、
 * 助手自己改不了。改它是 `PATCH /sessions/:id`：只有人能改（会话令牌是 403），没有编辑权限的人点了也是 403，原因写在下面，开关回到原来的样子。
 * 显示的值是 `value`（会话列表里这个会话的那一项，别人改了几秒内跟上；不在列表里时是会话视图里的）；请求在路上时显示要改成的值，
 * 改成之后把响应里的值写进会话列表和会话视图的缓存，不等列表重新读。会话已结束时只写一句结束时是什么，没有开关。
 */
export function SessionSecrets({
	id,
	value,
	ended,
}: {
	id: string;
	value: boolean;
	ended: boolean;
}) {
	const project = useProject();
	const client = useQueryClient();
	const describedBy = useId();
	const update = useMutation({
		mutationFn: (next: boolean) =>
			callApi(sessionsApi.update, { params: { id }, body: { use_project_secrets: next } }),
		onSuccess: (session) => {
			const next = session.use_project_secrets;
			client.setQueryData(
				apiQuery(sessionsApi.list, { params: { project } }).queryKey,
				(old) =>
					old && {
						...old,
						sessions: old.sessions.map((s) =>
							s.id === id ? { ...s, use_project_secrets: next } : s,
						),
					},
			);
			client.setQueryData(
				apiQuery(sessionsApi.get, { params: { id }, query: {} }).queryKey,
				(old) => old && { ...old, use_project_secrets: next },
			);
			void client.invalidateQueries({ queryKey: domainKey(sessionsApi.list) });
		},
	});
	if (ended) {
		return (
			<p data-testid="session-secrets" className="m-0 mb-4 text-xs text-fg-3">
				{SESSION.secrets.ended(value)}
			</p>
		);
	}
	const shown = update.isPending ? update.variables : value;
	return (
		<div data-testid="session-secrets" className="mb-4 flex flex-col gap-1.5">
			<Switch
				label={SESSION.secrets.label}
				checked={shown}
				disabled={update.isPending}
				aria-describedby={describedBy}
				onCheckedChange={(next) => update.mutate(next)}
			/>
			<p id={describedBy} data-testid="session-secrets-help" className="m-0 text-xs text-fg-3">
				{shown ? SESSION.secrets.on : SESSION.secrets.off}
				{SESSION.secrets.scope}
			</p>
			{update.isError && (
				<FormAlert>{`${SESSION.secrets.updateFailed}：${errorText(update.error)}`}</FormAlert>
			)}
		</div>
	);
}
