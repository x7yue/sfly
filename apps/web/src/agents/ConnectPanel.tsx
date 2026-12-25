import { CONNECT_PANEL, type ConnectStep, connectSteps } from "#/agents/agents-model";
import { Panel } from "#/components/page";
import { CodeBlock } from "@/components/ui/code-block";

/**
 * 接入步骤（接入面板与「接入一个新的 Agent」弹窗共用）：三步说明，第 1 步带真实注册命令与复制按钮。
 * 文案与命令在 agents-model.ts（connectSteps），这里只摆布。
 */
export function ConnectSteps({ command }: { command: string }) {
	const steps = connectSteps(command);
	return (
		<ol
			data-slot="connect-steps"
			className="m-0 grid list-none grid-cols-1 gap-5 p-0 md:grid-cols-3 md:gap-0"
		>
			{steps.map((step, index) => (
				<ConnectStepItem key={step.no} step={step} first={index === 0} />
			))}
		</ol>
	);
}

function ConnectStepItem({ step, first }: { step: ConnectStep; first: boolean }) {
	return (
		<li
			data-slot="connect-step"
			data-step={step.no}
			className={
				first
					? "flex min-w-0 flex-col gap-1.5"
					: "flex min-w-0 flex-col gap-1.5 md:border-l md:border-border md:pl-4"
			}
		>
			<div className="flex items-center gap-2.5">
				<span
					aria-hidden="true"
					className="grid size-6 flex-none place-items-center rounded-sm border border-border bg-muted font-mono text-caption font-medium text-ink-subtle"
				>
					{step.no}
				</span>
				<span className="text-body-strong text-foreground">{step.title}</span>
			</div>
			<p className="m-0 text-caption text-muted-foreground">{step.description}</p>
			{step.command !== undefined && <CodeBlock code={step.command} wrap="mono" className="mt-1" />}
		</li>
	);
}

/** 页内的接入面板（04-E「接入一个新的 Agent」）：标题、副文与三步。 */
export function ConnectPanel({ command }: { command: string }) {
	return (
		<Panel data-slot="connect-panel" aria-labelledby="connect-panel-title">
			<div className="flex flex-col gap-4 px-5 py-4.5">
				<div className="flex flex-col gap-1">
					<h2 id="connect-panel-title" className="m-0 text-lead text-foreground">
						{CONNECT_PANEL.title}
					</h2>
					<p className="m-0 text-meta text-muted-foreground">{CONNECT_PANEL.description}</p>
				</div>
				<ConnectSteps command={command} />
			</div>
		</Panel>
	);
}
