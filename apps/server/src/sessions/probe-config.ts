import { type AgentRef, agentKey } from "../agents/agent-ref.js";
import { DEFAULT_PROJECT, parseProjectId } from "../projects/project-id.js";

/** 出网名单容器上探测服务的地址（#498）：部署者写在控制面这一侧，按工作台的 Agent（项目 + 名字，#502）对应。 */
export const PROBES_ENV = "SFLY_FIREWALL_PROBES";

const NAME = /^[^\s=]+$/;
const HOST = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,251}[A-Za-z0-9_])?$/;

/**
 * 读 `SFLY_FIREWALL_PROBES`：空格或逗号分隔的「项目/工作台的 Agent 名=主机:端口」，例如 `default/workbench=sfly-workbench:47124`；
 * 不写项目（没有 `/`，compose 里的 `workbench=sfly-workbench:47124`）的是默认项目里的。名字里有 `/` 的 Agent 要写上项目。
 * 它说的是「部署者的出网名单容器在哪」，不是「哪台 Agent 是工作台」（那个只在库里，项目管理员登记，#549）：控制面把项目外 Agent
 * 的地址只发给这里写的地址，不用 Agent 自报的地址。写错时没有一台配置（`probes` 为空），原因只写第几条，不回显原文。
 */
export function probeConfig(text: string | undefined): {
	probes: WorkbenchProbes;
	problem?: string;
} {
	const probes = new WorkbenchProbes();
	const items = (text ?? "").split(/[\s,]+/).filter((item) => item !== "");
	for (const [index, item] of items.entries()) {
		const [target = "", address = ""] = item.split("=", 2);
		const slash = target.indexOf("/");
		const project = slash < 0 ? DEFAULT_PROJECT : parseProjectId(target.slice(0, slash));
		const name = slash < 0 ? target : target.slice(slash + 1);
		const colon = address.lastIndexOf(":");
		const host = address.slice(0, colon);
		const port = address.slice(colon + 1);
		const valid =
			item.split("=").length === 2 &&
			project !== undefined &&
			NAME.test(name) &&
			colon > 0 &&
			HOST.test(host) &&
			/^[0-9]{1,5}$/.test(port) &&
			Number(port) >= 1 &&
			Number(port) <= 65_535;
		if (!valid) {
			return {
				probes: new WorkbenchProbes(),
				problem: `${PROBES_ENV} 第 ${index + 1} 条要写成「项目/工作台的 Agent 名=主机:端口」（默认项目可以不写项目），所有工作台都按没有配置探测处理`,
			};
		}
		probes.set({ project, name }, address);
	}
	return { probes };
}

/** 工作台的 Agent（项目 + 名字）→ 探测服务的地址。 */
export class WorkbenchProbes {
	readonly #addresses = new Map<string, string>();

	set(agent: AgentRef, address: string): void {
		this.#addresses.set(agentKey(agent), address);
	}

	get(agent: AgentRef): string | undefined {
		return this.#addresses.get(agentKey(agent));
	}

	get size(): number {
		return this.#addresses.size;
	}
}
