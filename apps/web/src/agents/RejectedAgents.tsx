import type { RejectedAgentView } from "@sfly/schema";
import { DocPageLink } from "#/components/doc-page-link";
import { Banner } from "#/components/feedback/banner";
import { UntrustedText } from "#/components/untrusted-text";
import { formatDateTime } from "#/lib/format";

/**
 * 版本低于控制面最低支持版本、握手被拒绝的 Agent（#436，列表响应的 `rejected_agents`）：它们连不上，也就不会自动更新，
 * 要到机器上手动升级。放在 Agent 页顶部；没登记过的（第一次连接就被拒）也在这里。名字和版本是 Agent 自己上报的，经不可信文字的组件。
 */
export function RejectedAgents({ agents }: { agents: readonly RejectedAgentView[] }) {
	const first = agents[0];
	if (first === undefined) return null;
	return (
		<Banner tone="warn" title={`${agents.length} 台 Agent 版本太旧，连接被拒绝`}>
			<ul className="flex flex-col gap-0.5">
				{agents.map((agent) => (
					<li key={agent.name}>
						<span className="font-medium text-foreground">
							<UntrustedText text={agent.name} />
						</span>
						：版本{" "}
						<span className="font-mono">
							<UntrustedText text={agent.agent_version} />
						</span>{" "}
						低于最低支持的 <span className="font-mono">{agent.min_version}</span>（最近一次{" "}
						{formatDateTime(agent.rejected_at)}）
					</li>
				))}
			</ul>
			<p>
				控制面只支持上一个 Release 起的 Agent。在这些 Agent
				的机器上手动升级：重新运行安装命令，名称和凭据不变，见「
				<DocPageLink page="install-agent" />
				」的「版本与自动更新」。升级之后它连上来，这里就不再列出。
			</p>
		</Banner>
	);
}
