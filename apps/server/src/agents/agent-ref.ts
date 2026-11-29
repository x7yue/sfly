// Agent 的身份（#502）：项目 + 名字。名字只在项目里唯一，在线连接、派发、租约、任务的归属都按它认。
import type { ProjectId } from "../projects/project-id.js";

export interface AgentRef {
	readonly project: ProjectId;
	readonly name: string;
}

/** 按 Agent 建的表（连接表、心跳计数、要派发的 Agent）用的键；项目标识里没有 `/`，拼起来不会混。 */
export const agentKey = ({ project, name }: AgentRef): string => `${project}/${name}`;

/** 两个引用是不是同一台 Agent。 */
export const sameAgent = (a: AgentRef, b: AgentRef): boolean =>
	a.project === b.project && a.name === b.name;
