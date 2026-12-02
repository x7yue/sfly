import {
	domainKey,
	type Readiness,
	SESSION_MESSAGE_MAX_CHARS,
	type SessionGrants,
	sessionsApi,
} from "@sfly/schema";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useId, useRef, useState } from "react";
import { callApi } from "#/lib/api";
import { SESSION } from "#/lib/copy";
import { errorText } from "#/lib/format";
import { useProject } from "#/lib/project";
import { isShortcut, shortcutText } from "#/lib/shortcuts";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { FormAlert } from "@/components/ui/form-field";
import { Textarea } from "@/components/ui/textarea";
import { ExposureLine } from "./ExposureLine";
import { GrantsSummary } from "./GrantsSummary";
import { READINESS_ID, ReadinessLine } from "./ReadinessLine";
import { hasGrants, NO_GRANTS, SessionGrantsFields } from "./SessionGrantsFields";

/**
 * 助手页的输入框：多行输入「要做什么？」和「开始」（`POST /projects/default/sessions`，成功后跳到会话页）。
 * 助手没有就绪时输入框照常可以写，「开始」不可用（缺什么、该找谁写在输入框下面，`ReadinessLine`）；就绪时「开始」旁边一行小字写工作台在线；请求失败时留住写好的话，写明原因。
 * 同一个项目里别的会话在做时，新会话排队（#544）：照常跳到会话页，那里写排在第几位。
 * 输入框下面是「联调时可以使用项目密钥」的勾选（#497，默认不勾）和会话的勾选（#495：可以改的场景、可以用的 Agent、
 * 可以发消息的机器人，默认都不勾），默认收成一行摘要、点「修改」展开（#1083），都随新建会话的请求一起提交；之后在会话页改。
 */
export function NewSession({ readiness }: { readiness: Readiness }) {
	const project = useProject();
	const client = useQueryClient();
	const navigate = useNavigate();
	const [text, setText] = useState("");
	const [useSecrets, setUseSecrets] = useState(false);
	const [grants, setGrants] = useState<SessionGrants>(NO_GRANTS);
	const secretsId = useId();
	const secretsHint = useId();
	const create = useMutation({
		mutationFn: (first: string) =>
			callApi(sessionsApi.create, {
				params: { project },
				body: {
					text: first,
					use_project_secrets: useSecrets,
					// 没勾选任何东西时不带（和不写一样，什么都不勾）。
					...(hasGrants(grants) ? { grants } : {}),
				},
			}),
		onSuccess: (session) => {
			void client.invalidateQueries({ queryKey: domainKey(sessionsApi.list) });
			void navigate({ to: "/p/$project/sessions/$id", params: { project, id: session.id } });
		},
		// 失败也刷新：就绪状态、谁在做可能已经变了。
		onError: () => client.invalidateQueries({ queryKey: domainKey(sessionsApi.list) }),
	});
	// 不能用的原因只在输入框旁的就绪状态里写一处（ReadinessLine，逐条写缺什么、该找谁）；读屏用 aria-describedby 指过去。
	const notReady = !readiness.ready;
	const empty = text.trim() === "";
	const field = useRef<HTMLTextAreaElement>(null);
	const start = () => {
		if (notReady || empty || create.isPending) return;
		// 开始的这一刻就把焦点交给输入框：「开始」随即不可用，浏览器会让被禁用的按钮失去焦点、落到 body 上
		// （和会话页的「发送」一样）；失败时焦点在输入框、写好的话还在。成功后跳到会话页，输入框随之没有。
		field.current?.focus();
		create.mutate(text);
	};
	return (
		<form
			aria-label={SESSION.input.label}
			className="flex flex-col gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				start();
			}}
		>
			<Textarea
				ref={field}
				aria-label={SESSION.input.label}
				aria-describedby={notReady ? READINESS_ID : undefined}
				placeholder={SESSION.input.placeholder}
				value={text}
				maxLength={SESSION_MESSAGE_MAX_CHARS}
				rows={3}
				onChange={(event) => setText(event.target.value)}
				onKeyDown={(event) => {
					// Ctrl/⌘+Enter 开始（和会话页的「接着说」同一个快捷键），只在输入框里；Enter 是换行；输入法选字时的 Enter 不算
					// （keyCode 229：Safari 在组字结束的那次按键上 isComposing 已经是 false）。
					if (
						isShortcut("assistant-send", event) &&
						!(event.nativeEvent.isComposing || event.keyCode === 229)
					) {
						event.preventDefault();
						start();
					}
				}}
			/>
			{/* 密钥和三组勾选默认收成一行摘要（#1083），点「修改」才展开，说明跟着展开。 */}
			<GrantsSummary
				now={{
					secrets: useSecrets,
					scenarios: grants.scenarios.length,
					agents: grants.agents,
					bots: grants.feishu_bots,
				}}
			>
				<div className="flex flex-col gap-1">
					<label
						htmlFor={secretsId}
						className="inline-flex w-fit cursor-pointer items-center gap-2 text-sm text-fg-2 select-none"
					>
						<Checkbox
							id={secretsId}
							data-testid="new-session-secrets"
							checked={useSecrets}
							aria-describedby={secretsHint}
							onChange={(event) => setUseSecrets(event.target.checked)}
						/>
						{SESSION.secrets.label}
					</label>
					<p id={secretsHint} className="m-0 pl-6 text-xs text-fg-3">
						{useSecrets ? SESSION.secrets.on : SESSION.secrets.createHint}
					</p>
				</div>
				<div data-testid="new-session-grants" className="flex flex-col gap-1">
					<SessionGrantsFields project={project} value={grants} onChange={setGrants} />
					<p className="m-0 text-xs text-fg-3">{SESSION.grants.createHint}</p>
				</div>
			</GrantsSummary>
			{/* 不能用时缺什么、该找谁写在输入框和「开始」之间；可以用时一行小字在「开始」旁边。 */}
			{notReady && <ReadinessLine readiness={readiness} />}
			<div className="flex items-center gap-3">
				<Button
					type="submit"
					variant="primary"
					title={`${SESSION.input.start}（${shortcutText("assistant-send")}）`}
					aria-describedby={notReady ? READINESS_ID : undefined}
					disabled={notReady || empty || create.isPending}
				>
					{create.isPending ? SESSION.input.starting : SESSION.input.start}
				</Button>
				{!notReady && <ReadinessLine readiness={readiness} />}
			</div>
			{create.isError && (
				<FormAlert>{`${SESSION.createFailed}：${errorText(create.error)}`}</FormAlert>
			)}
			<ExposureLine exposure={readiness.exposure} />
		</form>
	);
}
