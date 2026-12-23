import { agentsApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { AgentRack } from "#/agents/AgentRack";
import { AgentsView } from "#/agents/AgentsView";
import { ConnectDialog } from "#/agents/ConnectDialog";
import { useConnectCommand } from "#/agents/connect-command";
import { CredentialsDialog } from "#/agents/credentials/CredentialsDialog";
import { RejectedAgents } from "#/agents/RejectedAgents";
import { useCanAdminAgents } from "#/agents/use-agent-admin";
import { apiQuery } from "#/lib/api";
import { PAGE } from "#/lib/copy";
import { STATUS_POLL_MS } from "#/lib/polling";
import { useProject } from "#/lib/project";
import { useNow } from "#/lib/use-now";

export const Route = createFileRoute("/p/$project/_shell/agents")({
	staticData: { crumb: PAGE.agents },
	component: AgentsPage,
});

function AgentsPage() {
	const project = useProject();
	const canAdmin = useCanAdminAgents();
	const command = useConnectCommand();
	const nowMs = useNow(true);
	const [connectOpen, setConnectOpen] = useState(false);
	const [issueOpen, setIssueOpen] = useState(false);
	const connectButton = useRef<HTMLButtonElement>(null);
	const agents = useQuery({
		...apiQuery(agentsApi.list, { params: { project } }),
		refetchInterval: STATUS_POLL_MS,
	});
	const data = agents.data;
	const hasAgents = (data?.agents.length ?? 0) > 0;
	// 从运行页点 Agent 名称跳来（/agents#agent-<name>）时，数据到之前锚点还不存在，浏览器不会滚动；
	// 槽位表与接入面板把机架面板推到首屏之外，所以列表渲染出来后补一次滚动。
	useEffect(() => {
		if (!hasAgents) return;
		const hash = window.location.hash;
		if (!hash.startsWith("#agent-")) return;
		const target = document.getElementById(decodeURIComponent(hash.slice(1)));
		if (target) target.scrollIntoView();
	}, [hasAgents]);
	return (
		<>
			<AgentsView
				project={project}
				canAdmin={canAdmin}
				command={command}
				nowMs={nowMs}
				agents={data?.agents}
				error={agents.isError ? agents.error : undefined}
				onRetry={() => void agents.refetch()}
				onConnect={() => setConnectOpen(true)}
				connectButtonRef={connectButton}
				rejected={<RejectedAgents agents={data?.rejected_agents ?? []} />}
				details={data?.agents.map((agent) => (
					<AgentRack
						key={agent.name}
						agent={agent}
						controlPlaneVersion={data.control_plane_version}
					/>
				))}
			/>
			<ConnectDialog
				open={connectOpen}
				onOpenChange={setConnectOpen}
				command={command}
				canAdmin={canAdmin}
				onIssue={() => {
					setConnectOpen(false);
					setIssueOpen(true);
				}}
				returnFocus={connectButton}
			/>
			<CredentialsDialog
				name={null}
				open={issueOpen}
				onOpenChange={setIssueOpen}
				returnFocus={connectButton}
			/>
		</>
	);
}
