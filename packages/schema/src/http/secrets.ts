import { z } from "zod";
import { dotSegmentMessage, isDotSegment } from "../text-safety.js";
import { endpoint, ProjectParams, Timestamp } from "./contract.js";

/**
 * 项目密钥的接口契约（约定见 ./contract.ts；#503，ADR 0029「密钥」）：长期存放的 secret 原值只在这里，加密存放。
 * **没有任何接口读回原值**，只能整个替换。资源类别是 `project`：列表和写都要「管理」范围，写只认人的凭据（登录、个人令牌）。
 * 名字按项目解析：别的项目里有没有同名的密钥，这里看不出来。
 */

/** 密钥值（JSON 文本）的上限：64 KiB。 */
export const SECRET_VALUE_MAX_BYTES = 64 * 1024;

/** 密钥名：1–64 个字母（任何文字）、数字、`_`、`-`、`.`，不能是 `.`、`..`（#791），项目内唯一。 */
export const SecretName = z
	.string()
	.regex(/^[\p{L}\p{N}_.-]{1,64}$/u, "密钥名是 1 到 64 个字母、数字、_、-、.")
	.refine((name) => !isDotSegment(name), dotSegmentMessage("密钥名"));
export type SecretName = z.infer<typeof SecretName>;

/**
 * 引用一个密钥的地方（#503）：哪个场景的哪个运行预设的哪个参数（`preset`），或者哪个场景最新版本里哪个入口节点上 secret 参数的默认值
 * （`version`；旧版本里的引用不算，触发只用最新版本）。
 */
export const SecretUse = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("preset"),
		scenario_id: z.string(),
		/** 场景现在的名称。 */
		scenario: z.string(),
		preset_id: z.string(),
		/** 运行预设现在的名称。 */
		preset: z.string(),
		/** 预设里引用它的参数名。 */
		param: z.string(),
	}),
	z.object({
		kind: z.literal("version"),
		scenario_id: z.string(),
		/** 场景现在的名称。 */
		scenario: z.string(),
		/** 最新版本的版本号。 */
		version: z.number().int(),
		/** 入口节点或子流程入口节点的 ID。 */
		node_id: z.string(),
		/** 默认值引用它的参数名。 */
		param: z.string(),
	}),
]);
export type SecretUse = z.infer<typeof SecretUse>;

/** 一个项目密钥：名字、最后一次设置的时间和人、引用它的地方；不含值。 */
export const SecretView = z.object({
	name: z.string(),
	created_at: Timestamp,
	updated_at: Timestamp,
	/** 最后设置它的人（显示名）。 */
	updated_by: z.string(),
	/** 引用它的地方：场景最新版本里的在前，再是运行预设，各按场景名排序；还被引用时不能删除。 */
	used_by: z.array(SecretUse),
});
export type SecretView = z.infer<typeof SecretView>;

const SecretParams = ProjectParams.extend({
	/** 密钥名。 */
	name: z.string().min(1),
});

export const secretsApi = {
	/** 项目里的全部密钥，按名字排序；只有名字和设置的时间、人，不含值。 */
	list: endpoint({
		method: "GET",
		path: "/projects/:project/secrets",
		summary: "列出项目密钥（只有名字和更新时间，没有值）",
		effect: "read",
		resource: { kind: "project", target: { params: "project" } },
		client: true,
		key: ["secrets", "list"],
		params: ProjectParams,
		response: z.object({ secrets: z.array(SecretView) }),
	}),
	/**
	 * 设置一个密钥：没有就新建（201），有就整个替换（200）。值是一个 JSON 值（字符串、数字、对象都行），JSON 文本不超过
	 * {@link SECRET_VALUE_MAX_BYTES} 字节，超过 400 `secret_too_large`；名字不合规则 400 `invalid_secret_name`。响应里没有值。
	 */
	set: endpoint({
		method: "PUT",
		path: "/projects/:project/secrets/:name",
		summary: "设置或整个替换一个项目密钥（响应里没有值）",
		effect: "write",
		resource: { kind: "project", target: { params: "project" } },
		client: true,
		key: ["secrets", "set"],
		params: SecretParams,
		body: z.strictObject({
			/** 密钥的值：任何 JSON 值，不能是 null。 */
			value: z.unknown().refine((value) => value !== undefined && value !== null, {
				message: "要给一个值（不能是 null）",
			}),
		}),
		response: SecretView,
	}),
	/**
	 * 删除一个密钥（204）。没有这个密钥 404 `not_found`。还被运行预设或场景的最新版本引用时 409 `secret_in_use`，details 是引用它的地方
	 * （{@link SecretUse} 的数组），先改掉这些引用再删。
	 */
	delete: endpoint({
		method: "DELETE",
		path: "/projects/:project/secrets/:name",
		summary: "删除一个项目密钥",
		effect: "write",
		resource: { kind: "project", target: { params: "project" } },
		removes: true,
		client: true,
		key: ["secrets", "delete"],
		params: SecretParams,
		response: z.undefined(),
	}),
};
