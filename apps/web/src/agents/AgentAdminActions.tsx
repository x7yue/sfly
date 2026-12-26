import {
	type AgentView,
	agentsApi,
	dashboardApi,
	domainKey,
	orchestrationsApi,
	runsApi,
} from "@sfly/schema";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { AdminErrorText } from "#/agents/admin-error";
import { queuedCount, usedSlots } from "#/agents/agent-status";
import { CredentialsDialog } from "#/agents/credentials/CredentialsDialog";
import { useCanAdminAgents } from "#/agents/use-agent-admin";
import { notify } from "#/components/feedback/notify";
import { UntrustedText } from "#/components/untrusted-text";
import { callApi } from "#/lib/api";
import { AGENT_DEREGISTER, AGENT_DISABLE } from "#/lib/copy";
import { useProject } from "#/lib/project";
import { untrustedPlain } from "#/lib/untrusted-text";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { FormAlert } from "@/components/ui/form-field";
import { KeyRoundIcon } from "@/components/ui/icon";

/**
 * 一台 Agent 的管理操作（机架头部右侧，只有能管理的人看得到，`useCanAdminAgents`）：「凭据」打开凭据弹窗；
 * 「停用」（停用中的是「恢复」）和「注销」都要二次确认，确认框里写准会发生什么、和另一种差在哪：
 * 停用会断开连接、手上的任务按失联处理，而且停不下那台机器上正在跑的任务；注销还会吊销全部凭据、删掉登记、释放名字，不能恢复。
 */
export function AgentAdminActions({ agent }: { agent: AgentView }) {
	const canAdmin = useCanAdminAgents();
	const [credentials, setCredentials] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const [deregistering, setDeregistering] = useState(false);
	const credentialsButton = useRef<HTMLButtonElement>(null);
	const toggleButton = useRef<HTMLButtonElement>(null);
	const deregisterButton = useRef<HTMLButtonElement>(null);
	if (!canAdmin) return null;
	const disabled = agent.disabled_at !== null;
	return (
		<>
			{/* 主次层级：凭据最常用，用默认（secondary）描边按钮；停用 / 恢复是次要动作，用 ghost；注销是危险动作，用 danger 描边。 */}
			<Button
				ref={credentialsButton}
				size="sm"
				aria-label={`${untrustedPlain(agent.name)} 的凭据`}
				onClick={() => setCredentials(true)}
			>
				<KeyRoundIcon />
				凭据
			</Button>
			<Button
				ref={toggleButton}
				variant="ghost"
				size="sm"
				aria-label={`${disabled ? "恢复" : "停用"} ${untrustedPlain(agent.name)}`}
				onClick={() => setConfirming(true)}
			>
				{disabled ? AGENT_DISABLE.enable.title : AGENT_DISABLE.disable.title}
			</Button>
			<Button
				ref={deregisterButton}
				variant="danger"
				size="sm"
				aria-label={`${AGENT_DEREGISTER.title} ${untrustedPlain(agent.name)}`}
				onClick={() => setDeregistering(true)}
			>
				{AGENT_DEREGISTER.title}
			</Button>
			<CredentialsDialog
				name={agent.name}
				open={credentials}
				onOpenChange={setCredentials}
				returnFocus={credentialsButton}
			/>
			<DisableDialog
				agent={agent}
				open={confirming}
				onOpenChange={setConfirming}
				returnFocus={toggleButton}
			/>
			<DeregisterDialog
				agent={agent}
				open={deregistering}
				onOpenChange={setDeregistering}
				returnFocus={deregisterButton}
			/>
		</>
	);
}

/** 停用、恢复和注销之后，Agent 列表、它手上任务所在的运行、场景的预检、控制台都变了。 */
function useInvalidateAfterToggle() {
	const queryClient = useQueryClient();
	return () => {
		for (const key of [
			domainKey(agentsApi.list),
			domainKey(runsApi.get),
			domainKey(orchestrationsApi.list),
			domainKey(dashboardApi.get),
		]) {
			void queryClient.invalidateQueries({ queryKey: key });
		}
	};
}

/** 停用或恢复的确认框（按这台 Agent 现在是不是停用的，写停用或恢复）。 */
function DisableDialog({
	agent,
	open,
	onOpenChange,
	returnFocus,
}: {
	agent: AgentView;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	returnFocus: React.RefObject<HTMLElement | null>;
}) {
	const project = useProject();
	const disabled = agent.disabled_at !== null;
	const invalidate = useInvalidateAfterToggle();
	const toggle = useMutation({
		mutationFn: () =>
			callApi(disabled ? agentsApi.enable : agentsApi.disable, {
				params: { project, name: agent.name },
			}),
		onSuccess: () => {
			invalidate();
			onOpenChange(false);
			notify.success(`${disabled ? "已恢复" : "已停用"} ${untrustedPlain(agent.name)}`);
		},
	});
	useEffect(() => {
		if (open) toggle.reset();
	}, [open, toggle.reset]);
	const running = usedSlots(agent);
	const queued = queuedCount(agent);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="w-[520px]" finalFocus={returnFocus}>
				<DialogHeader>
					<DialogTitle>
						{disabled ? AGENT_DISABLE.enable.title : AGENT_DISABLE.disable.title}{" "}
						<span className="font-mono">
							<UntrustedText text={agent.name} />
						</span>
						？
					</DialogTitle>
					<DialogDescription>
						{disabled ? AGENT_DISABLE.enable.effect : AGENT_DISABLE.disable.effect}
					</DialogDescription>
				</DialogHeader>
				<DialogBody>
					{disabled ? (
						<p className="m-0 text-body text-ink-subtle">{AGENT_DISABLE.enable.compromised}</p>
					) : (
						<ul
							aria-label="停用的后果"
							className="m-0 flex list-none flex-col gap-2 p-0 text-body text-ink-subtle"
						>
							<li data-slot="disable-running">
								{running > 0 ? AGENT_DISABLE.disable.running(running) : AGENT_DISABLE.disable.idle}
							</li>
							<li data-slot="disable-task-credentials">{AGENT_DISABLE.disable.taskCredentials}</li>
							{queued > 0 && (
								<li data-slot="disable-queued">{AGENT_DISABLE.disable.queued(queued)}</li>
							)}
							{agent.referencing_orchestrations > 0 && (
								<li>{AGENT_DISABLE.disable.referenced(agent.referencing_orchestrations)}</li>
							)}
							<li data-slot="disable-not-stopped" className="text-warn">
								{AGENT_DISABLE.disable.notStopped}
							</li>
						</ul>
					)}
					{toggle.isError && (
						<FormAlert>
							{disabled ? "恢复" : "停用"}失败：
							<AdminErrorText error={toggle.error} />
						</FormAlert>
					)}
				</DialogBody>
				<DialogFooter>
					<Button variant="ghost" onClick={() => onOpenChange(false)}>
						取消
					</Button>
					<Button
						variant={disabled ? "primary" : "danger"}
						disabled={toggle.isPending}
						onClick={() => toggle.mutate()}
					>
						{disabled ? AGENT_DISABLE.enable.title : AGENT_DISABLE.disable.title}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/**
 * 注销的确认框（#1272）：和「停用」的差别逐条写（{@link AGENT_DEREGISTER}）。注销成功后只让列表重新读一次
 * （`useInvalidateAfterToggle`），不做乐观更新：名字是不是真的释放了、这台 Agent 是不是真的从列表里消失了，以控制面的回答为准。
 */
function DeregisterDialog({
	agent,
	open,
	onOpenChange,
	returnFocus,
}: {
	agent: AgentView;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	returnFocus: React.RefObject<HTMLElement | null>;
}) {
	const project = useProject();
	const invalidate = useInvalidateAfterToggle();
	const deregister = useMutation({
		mutationFn: () => callApi(agentsApi.deregister, { params: { project, name: agent.name } }),
		onSuccess: () => {
			invalidate();
			onOpenChange(false);
			notify.success(`已${AGENT_DEREGISTER.title} ${untrustedPlain(agent.name)}`);
		},
	});
	useEffect(() => {
		if (open) deregister.reset();
	}, [open, deregister.reset]);
	const running = usedSlots(agent);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="w-[520px]" finalFocus={returnFocus}>
				<DialogHeader>
					<DialogTitle>
						{AGENT_DEREGISTER.title}{" "}
						<span className="font-mono">
							<UntrustedText text={agent.name} />
						</span>
						？
					</DialogTitle>
					<DialogDescription>{AGENT_DEREGISTER.effect}</DialogDescription>
				</DialogHeader>
				<DialogBody>
					<ul
						aria-label="注销和停用的差别"
						className="m-0 flex list-none flex-col gap-2 p-0 text-body text-ink-subtle"
					>
						<li data-slot="deregister-irreversible">{AGENT_DEREGISTER.differences.irreversible}</li>
						<li data-slot="deregister-name">{AGENT_DEREGISTER.differences.name}</li>
						<li data-slot="deregister-history">{AGENT_DEREGISTER.differences.history}</li>
						<li data-slot="deregister-task">
							{running > 0
								? AGENT_DEREGISTER.differences.running(running)
								: AGENT_DEREGISTER.differences.idle}
						</li>
						<li data-slot="deregister-reconnect" className="text-warn">
							{AGENT_DEREGISTER.reconnect}
						</li>
					</ul>
					{deregister.isError && (
						<FormAlert>
							{AGENT_DEREGISTER.title}失败：
							<AdminErrorText error={deregister.error} />
						</FormAlert>
					)}
				</DialogBody>
				<DialogFooter>
					<Button variant="ghost" onClick={() => onOpenChange(false)}>
						取消
					</Button>
					<Button
						variant="danger"
						disabled={deregister.isPending}
						onClick={() => deregister.mutate()}
					>
						{AGENT_DEREGISTER.title}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
