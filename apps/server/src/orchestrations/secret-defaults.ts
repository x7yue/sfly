import { clipText, NAME_MAX_CHARS } from "@sfly/orchestration";
import {
	type OrchestrationNode,
	SECRET_REF_UNKNOWN,
	type SecretDefaultProblem,
	SecretName,
	type StoredNode,
} from "@sfly/schema";

/*
 * 场景版本里 secret 参数的默认值（#503，ADR 0034，docs/SEMANTICS.md §2.1）：secret 参数不写 `default`，默认值只能引用项目密钥
 * （`secret_ref`）。保存时 {@link secretParamProblems} 检查写法；引用的密钥在不在只提醒（{@link secretRefUnknownWarnings}），
 * 触发前的预检里是阻断项。版本里没有 secret 的原值，读取不用打码。
 */

type EntryNode = Extract<OrchestrationNode, { kind: "entry" | "subflow_entry" }>;

/**
 * 这里处理的文档：保存的（`OrchestrationDocument`）和读到的（`StoredOrchestrationDocument`，历史版本里可能有已移除种类的节点，
 * ADR 0028）都是，只看入口节点和子流程入口节点。
 */
interface Doc {
	nodes: readonly StoredNode[];
}

const isEntry = (node: StoredNode): node is EntryNode =>
	node.kind === "entry" || node.kind === "subflow_entry";

/** 有没有默认值：没写（undefined）和 null 都是没有，和触发时补参数（`fillParams`）一致。 */
const hasValue = (value: unknown): boolean => value !== undefined && value !== null;

/** 文档里每个引用项目密钥的默认值：在哪个入口节点、哪个参数、引用哪个密钥。 */
export function secretRefsIn(document: Doc): { node_id: string; param: string; secret: string }[] {
	return document.nodes
		.filter(isEntry)
		.flatMap((node) =>
			node.params.flatMap((p) =>
				p.secret_ref === undefined
					? []
					: [{ node_id: node.id, param: p.name, secret: p.secret_ref }],
			),
		);
}

/**
 * 保存的文档里 secret 参数写法不对的地方（400 `secret_param_default`）：secret 参数写了 `default`、普通参数写了 `secret_ref`、
 * 密钥名不合规则。空表示没有问题。
 */
export function secretParamProblems(document: Doc): SecretDefaultProblem[] {
	return document.nodes.filter(isEntry).flatMap((node) =>
		node.params.flatMap((p): SecretDefaultProblem[] => {
			const at = { node_id: node.id, param: p.name };
			if (p.secret && hasValue(p.default)) return [{ ...at, reason: "secret_default" }];
			if (p.secret_ref === undefined) return [];
			if (!p.secret) return [{ ...at, reason: "ref_not_secret" }];
			if (!SecretName.safeParse(p.secret_ref).success)
				return [{ ...at, reason: "ref_invalid_name" }];
			return [];
		}),
	);
}

/** 一个写法不对的地方，写成给人看的一句话（保存被拒绝时的错误信息）。 */
export function describeSecretDefaultProblem({
	node_id: node,
	param,
	reason,
}: SecretDefaultProblem): string {
	const where = `参数 ${param}（入口节点 ${node}）`;
	switch (reason) {
		case "secret_default":
			return `${where}是 secret 参数，不能写默认值：版本保存之后不能修改，原值会一直留在版本里。在项目密钥里设好值，默认值写成引用它（secret_ref）`;
		case "ref_not_secret":
			return `${where}不是 secret 参数，不能引用项目密钥（secret_ref）：把它改成 secret 参数，或者写普通的默认值`;
		case "ref_invalid_name":
			return `${where}引用的密钥名不合规则：密钥名是 1 到 64 个字母（任何文字）、数字、_、-、.`;
	}
}

/**
 * 保存时的提醒：secret 参数的默认值引用了项目里没有的密钥（`existing` 是项目里有的密钥名）。不阻断保存：密钥可以之后再设；
 * 触发前的预检里同一个 `code` 是阻断项。
 */
export function secretRefUnknownWarnings(
	document: Doc,
	existing: ReadonlySet<string>,
): Array<{ code: string; message: string; node_id: string; input: string }> {
	return secretRefsIn(document)
		.filter((ref) => !existing.has(ref.secret))
		.map((ref) => ({
			code: SECRET_REF_UNKNOWN,
			node_id: ref.node_id,
			input: ref.param,
			message: `参数 ${clipText(ref.param, NAME_MAX_CHARS)} 的默认值引用的项目密钥 ${clipText(ref.secret, NAME_MAX_CHARS)} 在这个项目里没有：设好这个密钥之前不能触发`,
		}));
}
