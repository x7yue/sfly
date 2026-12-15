import { clipText, messageText, NAME_MAX_CHARS, nodeNameParts } from "@sfly/orchestration";
import { DEV_VERSION, type StoredOrchestrationDocument } from "@sfly/schema";
import { agentDevNames } from "../agents/project-agents.js";
import type { Db, Tx } from "../db/database.js";
import { agentFor } from "../engine/chain.js";
import type { ProjectId } from "../projects/project-id.js";
import type { PreflightProblem } from "./preflight.js";

/** 「已经加载它的 Agent」最多列出几台，多出来的写台数。 */
const LISTED_LOADERS = 5;

/**
 * 在线的 Agent 以开发模式（`sfly dev`）加载的节点包：Agent 名称 → 包名。
 * 不在线的 Agent 不在里面：库里记着的是它上次连接时上报的，现在它重新连上、或者重启之后加载了什么，控制面不知道。
 * 从没上报过开发包清单的在线 Agent（#1215：新协议 Agent 刚连上、还没发 DevPackages 时是这样）也不在里面，
 * 按同样「不知道」的规则处理，不在这里阻断。
 */
type LoadedDevPackages = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * 锁定开发版本（`包名@dev`，docs/SEMANTICS.md §7 第 3 条）的节点，派发到的 Agent 必须已经加载了这个包：
 * 没有加载时任务到了那个 Agent 上只会以 env_error 失败，场景要跑到那个节点才知道，所以触发前就阻断。
 * 只判断在线的 Agent：不在线的、没有注册过的 Agent 不知道它加载了什么，按离线的规则排队、
 * 没有注册过的由 `agent_not_registered` 指出，这里都不另外阻断。
 * 每个没有加载的节点一条，并写明哪台在线的 Agent 已经加载了同一个包。
 */
function devPackageProblems(
	doc: StoredOrchestrationDocument,
	loaded: LoadedDevPackages,
): PreflightProblem[] {
	const problems: PreflightProblem[] = [];
	const clip = (name: string) => clipText(name, NAME_MAX_CHARS);
	// 每个包：加载了它的在线 Agent 的名称（排好序）。判断过的节点所在的 Agent 一定不在里面。
	const loaders = new Map<string, string[]>();
	const loadersOf = (pkg: string) => {
		let names = loaders.get(pkg);
		if (!names) {
			names = [];
			for (const [name, packages] of loaded) if (packages.has(pkg)) names.push(name);
			names.sort();
			loaders.set(pkg, names);
		}
		return names;
	};
	for (const node of doc.nodes) {
		if (node.kind !== "package" || doc.packages[node.package] !== DEV_VERSION) continue;
		const agent = agentFor(doc, node);
		const here = loaded.get(agent);
		if (here === undefined || here.has(node.package)) continue;
		const others = loadersOf(node.package);
		const listed = others.slice(0, LISTED_LOADERS).map(clip).join("、");
		const alternative =
			others.length === 0
				? ""
				: `，或者把这个节点的 Agent 改成已经加载它的 ${listed}${
						others.length > LISTED_LOADERS ? ` 等 ${others.length} 台` : ""
					}`;
		problems.push({
			code: "dev_package_not_loaded",
			message: `节点 ${messageText(nodeNameParts(node))} 用的是开发版本 ${clip(node.package)}@${DEV_VERSION}，但它派发到的 Agent ${clip(agent)} 没有加载：在 ${clip(agent)} 所在的机器上、节点包源码目录下运行 sfly dev 加载它${alternative}`,
			node_id: node.id,
		});
	}
	return problems;
}

/** 这个项目里在线的 Agent 当前加载的开发版本（读库一次）；文档没有锁定开发版本时不读。 */
async function loadedDevPackages(
	db: Db | Tx,
	project: ProjectId,
): Promise<Map<string, Set<string>>> {
	const rows = (await agentDevNames(db, project)).filter(
		(r) => r.status === "online" && r.devNames !== null,
	);
	return new Map(rows.map((r) => [r.name, new Set(r.devNames as string[])]));
}

/** {@link devPackageProblems}：读在线 Agent 的开发版本。`db` 由调用方传，触发准入在事务里传事务对象。 */
export async function checkDevPackagesLoaded(
	db: Db | Tx,
	project: ProjectId,
	doc: StoredOrchestrationDocument,
): Promise<PreflightProblem[]> {
	if (!Object.values(doc.packages).includes(DEV_VERSION)) return [];
	return devPackageProblems(doc, await loadedDevPackages(db, project));
}
