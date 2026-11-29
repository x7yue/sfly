import { describeNameProblem, nameProblem, withoutEdgeWhitespace } from "./text-safety.js";

/** 场景文档里写名字的地方：节点、注释框（只读这里用到的几项；旧版本的文档可能没解析过，字段一律按 unknown 看）。 */
interface NamedDocument {
	nodes: ReadonlyArray<{ id: string; kind: string; display_name?: unknown; name?: unknown }>;
	annotations?: ReadonlyArray<{ id: string; title?: unknown }>;
}

/** 文档里的一个名字：位置（和 zod 的 issue 一样的 `path`）、说的时候怎么称呼它、值。 */
interface NameSite {
	key: string;
	path: Array<string | number>;
	what: string;
	value: string;
}

function sitesOf(document: NamedDocument): NameSite[] {
	const sites: NameSite[] = [];
	for (const [i, node] of document.nodes.entries()) {
		if (typeof node.display_name === "string") {
			sites.push({
				key: `node:${node.id}:display_name`,
				path: ["nodes", i, "display_name"],
				what: `节点 ${node.id} 的显示名称`,
				value: node.display_name,
			});
		}
		if (node.kind === "subflow_entry") {
			// 实际显示的名称：没写 `name` 的（旧版本的写法）用节点 ID（`@sfly/orchestration` 的 `subflowName`），一样要查。
			const named = typeof node.name === "string";
			sites.push({
				key: `node:${node.id}:name`,
				path: named ? ["nodes", i, "name"] : ["nodes", i, "id"],
				what: named
					? `子流程 ${node.id} 的名称`
					: `子流程 ${node.id} 的名称（没写名称，用节点 ID）`,
				value: named ? (node.name as string) : node.id,
			});
		}
	}
	for (const [i, annotation] of (document.annotations ?? []).entries()) {
		if (typeof annotation.title === "string") {
			sites.push({
				key: `annotation:${annotation.id}:title`,
				path: ["annotations", i, "title"],
				what: `注释框 ${annotation.id} 的标题`,
				value: annotation.title,
			});
		}
	}
	return sites;
}

/**
 * 场景文档里成员写的名字（节点的显示名称、子流程的名称、注释框的标题，#714）要过名字的那张表（{@link nameProblem}，和令牌的名称同一个
 * 判断），只查这次保存**新写的或改了的**：和上一个版本里同一个节点（注释框）的同一项一样的不查，库里已有的旧名字照样带过去
 * （和严格保存只拦新带进来的警告同一个口径，#923）。所以恢复旧版本、复制场景不经过这里，局部编辑没碰到的节点也不受影响。
 * 查的是文档里存下来的原样字符串（存的就是原样，读它的不只是控制台）：先逐字符过表，表里的字符在首尾也照样拒（换行、制表符、U+FEFF、
 * U+2028 这类）；只有 {@link withoutEdgeWhitespace} 那份集合里的空白（都不在表里）在首尾不算。不用 `trim()`：它去掉的字符里有一批正是
 * 表里的。没写名称的子流程按实际显示的名称查，即节点 ID 原样（`subflowName`）。空的不查（「不能为空」由各处自己说）。
 * 读版本的 schema 不加这条：存量的版本照常能读。
 */
export function documentNameIssues(
	document: NamedDocument,
	before: NamedDocument | undefined,
): { path: Array<string | number>; message: string }[] {
	const previous = new Map(before ? sitesOf(before).map((site) => [site.key, site.value]) : []);
	return sitesOf(document).flatMap((site) => {
		if (previous.get(site.key) === site.value) return [];
		const problem = nameProblem(withoutEdgeWhitespace(site.value));
		return problem === undefined
			? []
			: [{ path: site.path, message: describeNameProblem(site.what, problem) }];
	});
}
