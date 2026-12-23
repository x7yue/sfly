import { z } from "zod";
import { codePointLength } from "../display-text.js";
import { endpoint, Timestamp } from "./contract.js";

/**
 * 运行预设（GLOSSARY「运行预设」，ADR 0024）相关接口的契约（约定见 ./contract.ts）。
 *
 * 运行预设是场景的设置，和运行通知一样不属于场景版本：增删改立即生效，不产生新版本。
 * 每个预设保存入口节点的一部分参数（预设参数），按参数名称对照场景最新版本的入口参数声明。
 * 触发时带上预设的 ID（runsApi.trigger 的 `preset`），未覆盖的预设参数由控制面填入预设的值，也可在本次运行时临时覆盖。
 */

/** 预设名称的长度上限（Unicode 字符数，去掉首尾空白之后）。 */
export const PRESET_NAME_MAX = 40;
/** 预设说明的长度上限（Unicode 字符数，去掉首尾空白之后）。 */
export const PRESET_DESCRIPTION_MAX = 200;

/**
 * 长度和场景文档里显示用的文字一样按 Unicode 字符（码点）计（{@link codePointLength}），一个 emoji 算一个；
 * 不同的是按去掉首尾空白之后的文字判断。
 */
const atMost = (max: number) => (text: string) => codePointLength(text) <= max;

/** 预设名称：去掉首尾空白后 1 到 {@link PRESET_NAME_MAX} 个字符，场景内唯一（区分大小写）。 */
export const PresetName = z
	.string()
	.trim()
	.min(1, "名称不能为空")
	.refine(atMost(PRESET_NAME_MAX), `名称不能超过 ${PRESET_NAME_MAX} 个字符`);

/** 预设说明：去掉首尾空白后不超过 {@link PRESET_DESCRIPTION_MAX} 个字符。 */
export const PresetDescription = z
	.string()
	.trim()
	.refine(atMost(PRESET_DESCRIPTION_MAX), `说明不能超过 ${PRESET_DESCRIPTION_MAX} 个字符`);

/**
 * 保存场景版本时，原来可用、对照新版本会失效的运行预设各给出一条警告（orchestrationsApi.saveVersion 的 `warnings`），
 * 警告的 `code` 是这个值。
 */
export const PRESET_INVALIDATED_WARNING = "preset_invalidated";

/**
 * 预设里的一个预设参数（#503，ADR 0034）：一个普通的值，或者对项目密钥的引用。预设里不存 secret 的值：按 secret 对待的参数只能引用密钥。
 * - 引用：`{name, secret: true, secret_ref}`，`secret_ref` 是项目密钥的名字，没有 `value`。用这个预设触发时，派发时取密钥当时的值。
 * - 值：`{name, secret, value}`。`secret` 为 true 时 `value` 是 `******`：参数现在声明为 secret 而预设里存的是普通的值（保存之后声明才
 *   改成 secret 的，预设失效 `secret_value`，要改成引用），或者参数已不在最新版本里（预设失效 `missing`；它之前可能声明过 secret，
 *   遮住过的值不因删掉声明露出来）。
 *
 * 用这个预设触发时，未在请求里给出的预设参数沿用预设的值；也可以在请求的 `params` 或 `secret_refs` 中为本次运行临时覆盖。
 */
export const PresetParamView = z.union([
	z.object({
		name: z.string(),
		secret: z.literal(true),
		/** 引用的项目密钥的名字（按场景所在的项目找）。 */
		secret_ref: z.string(),
	}),
	z.object({
		name: z.string(),
		/** 参数现在声明为 secret、或已不在最新版本里：`value` 是 `******`，预设失效。 */
		secret: z.boolean(),
		/** 固定的值；`secret` 时是 `******`。 */
		value: z.unknown(),
	}),
]);

/**
 * 预设和最新版本对不上的一处（GLOSSARY「失效的运行预设」）：`missing` 是预设参数已不存在（被删除或改名），
 * `type_mismatch` 是保存的值不符合它现在的类型，`secret_value` 是参数现在声明为 secret、预设里存的却是普通的值（要改成引用项目密钥）。
 * 引用的密钥的值类型对不对，预设里看不出来（不解密），触发时检查。
 */
export const PresetProblemView = z.object({
	/** 有问题的预设参数的名称。 */
	param: z.string(),
	/** 给代码按原因分支用；要显示给人看，用 `message`。 */
	reason: z.enum(["missing", "type_mismatch", "secret_value"]),
	/**
	 * 写成一句话的原因：哪个参数、什么问题，类型不对时写明它现在的类型，例如「参数 host 已不存在」。
	 * 控制台和命令行都直接显示它，409 `preset_invalid` 和 `preset_invalidated` 警告的消息里也是同样的写法。
	 */
	message: z.string(),
});

/**
 * 预设视图里的一条提示（`warnings`，#702）：不阻止保存和使用这个预设，但用它触发会遇到的问题，保存时就能看见。
 * 现在只有 `secret_params_too_large`（和预检的同一条、触发时的拒绝是同一个判断，见 `secretSizePreflight`）：
 * 用这个预设触发（其余参数取默认值）时，所有 secret 参数的值合计超过上限，会被拒绝。
 */
export const PresetWarningView = z.object({
	/** 给代码按种类分支用；要显示给人看，用 `message`。 */
	code: z.string(),
	/**
	 * 写成给人看的说明，和预检里的同一条一样：分行写明原因（合计约多少、上限多少）、占得最多的参数和怎么办，
	 * 只有取整的个数，不含任何值的片段。
	 */
	message: z.string(),
});

export const PresetView = z.object({
	id: z.string(),
	name: z.string(),
	description: z.string(),
	/** 预设参数，按最新版本入口参数的声明顺序；已不在声明里的排在后面。 */
	params: z.array(PresetParamView),
	/** `invalid` 是失效的运行预设：不能用来触发运行（409 `preset_invalid`），改好之后恢复 `ok`。 */
	status: z.enum(["ok", "invalid"]),
	/** 失效的原因，按参数名称排序；`status` 为 `ok` 时为空。 */
	problems: z.array(PresetProblemView),
	/**
	 * 不阻止保存和使用的提示，正常时为空（#702）：用这个预设触发会被拒绝的原因。现在只有 secret 参数的值合计太大
	 * （`secret_params_too_large`，见 {@link PresetWarningView}）。旧版本的控制面没有这个字段，读不到时当作没有提示。
	 */
	warnings: z.array(PresetWarningView).optional(),
	/** 最后修改人的名字。 */
	updated_by: z.string(),
	/** 最后修改时间（控制面时间）。 */
	updated_at: Timestamp,
});

/**
 * 请求体里的一个预设参数：`{name, value}` 保存一个普通的值，`{name, secret_ref}` 引用项目密钥（#503，ADR 0034），两者只能给一个。
 * 参数现在声明为 secret 时只能引用密钥，给 `value` 被拒绝；声明是普通参数的也可以引用密钥，它的值同样按 secret 打码。
 * 引用的密钥要在场景所在的项目里存在。都没有给、两个都给时 400 `invalid_preset`。
 */
export const PresetParamInput = z.strictObject({
	/** 入口参数的名称。 */
	name: z.string(),
	/** 预设保存的值（未在触发请求里覆盖时沿用它）。和 `secret_ref` 二选一。 */
	value: z.unknown().optional(),
	/** 引用的项目密钥的名字（规则见 `SecretName`，不合规则时 400 `invalid_preset`）。和 `value` 二选一。 */
	secret_ref: z.string().min(1).optional(),
});

/** 场景 id。 */
const IdParams = z.object({ id: z.string().min(1) });
const PresetIdParams = z.object({
	/** 场景 id。 */
	id: z.string().min(1),
	/** 运行预设的 id。 */
	presetId: z.string().min(1),
});

/**
 * 修改预设的请求体：只写要改的项，至少一项。没有 `params` 就不改预设参数（只改名称或说明，失效的预设也可以改名）；
 * 给了 `params` 时它是预设参数的完整清单，和新建时按同样的规则检查。
 */
export const PresetChanges = z
	.strictObject({
		/** 新名称（场景内唯一）。 */
		name: PresetName.optional(),
		/** 新说明。 */
		description: PresetDescription.optional(),
		/** 预设参数的完整清单（整份替换）；不给就不改预设参数。 */
		params: z.array(PresetParamInput).optional(),
	})
	.refine(
		(b) => b.name !== undefined || b.description !== undefined || b.params !== undefined,
		"没有要修改的字段",
	);

export const presetsApi = {
	/**
	 * 场景的运行预设，按名称排序。每个预设的 `status` 和 `problems` 对照场景最新版本入口节点的参数声明：
	 * 预设参数已不存在或保存的值不符合现在的类型时是失效的运行预设。`warnings` 是保存时就能看见的、用它触发会被拒绝的提示
	 * （#702，见 {@link PresetWarningView}），不阻止使用。场景不存在时 404 `not_found`。
	 */
	list: endpoint({
		method: "GET",
		path: "/orchestrations/:id/presets",
		summary: "列出一个场景的运行预设（保存的入口参数取值，含失效的）",
		effect: "read",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["presets", "list"],
		params: IdParams,
		response: z.object({ presets: z.array(PresetView) }),
	}),
	/**
	 * 新建运行预设（201，写操作的身份记为最后修改人）。`params` 是预设参数的完整清单，
	 * 对照最新版本检查：参数已声明、值符合类型（不做类型转换，`json` 接受任何值）、字符串不为空，
	 * 至少一个参数，不能重复；secret 参数只能引用项目密钥（{@link PresetParamInput}），引用的密钥要存在。
	 * 不通过时 400 `invalid_preset`，details 是 zod 格式的问题清单（`path` 指出字段，`message` 写明原因）；
	 * 入口节点没有声明参数（包括场景还没有版本）时同样是 `invalid_preset`。
	 * 名称要过名字的那张表（#714，和令牌的名称同一个判断），不合格时同样是 `invalid_preset`，问题指着 `name`、写明第几个字符；复制时的新名称
	 * 同样，修改时只在改了名字时查（带着和现在一样的旧名字照样能改别的项）。
	 * 名称在场景内已被占用时 409 `preset_name_taken`。场景不存在时 404 `not_found`。
	 * 响应里的 `warnings` 同 `list`（#702）：用它触发会被拒绝时保存也能看见，但保存本身照旧成功。
	 */
	create: endpoint({
		method: "POST",
		path: "/orchestrations/:id/presets",
		summary: "给一个场景新建运行预设",
		effect: "write",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["presets", "create"],
		params: IdParams,
		body: z.strictObject({
			name: PresetName,
			description: PresetDescription.default(""),
			params: z.array(PresetParamInput),
		}),
		requestError: () => ({ code: "invalid_preset" }),
		response: PresetView,
	}),
	/**
	 * 修改运行预设（写操作的身份和时间记为最后修改人）：立即生效，不产生新的场景版本；
	 * 两个人同时改时后保存的覆盖先保存的，不做冲突检测。请求体见 {@link PresetChanges}：没有 `params` 时只改名称和说明；
	 * 给了 `params` 时 400 `invalid_preset` 的规则同新建（引用照原样写回去就是沿用）。
	 * 请求体不符合要求（含没有任何要修改的字段）同样是 400 `invalid_preset`。
	 * 新名称被场景里别的预设占用时 409 `preset_name_taken`。预设不存在或不属于这个场景时 404 `preset_not_found`。
	 * 场景归档期间也能修改。
	 */
	update: endpoint({
		method: "PATCH",
		path: "/orchestrations/:id/presets/:presetId",
		summary: "修改一个运行预设（一组保存的入口参数取值）",
		effect: "write",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["presets", "update"],
		params: PresetIdParams,
		body: PresetChanges,
		requestError: () => ({ code: "invalid_preset" }),
		response: PresetView,
	}),
	/**
	 * 复制运行预设（201）：在控制面复制，说明和预设参数（值和对项目密钥的引用）不变，新的 ID，
	 * 请求体里是新名称（规则同新建），最后修改人记为复制的人。新名称已被占用时 409 `preset_name_taken`，
	 * 预设不存在或不属于这个场景时 404 `preset_not_found`。场景归档期间也能复制。引用的项目密钥在复制的同时被删掉时不复制，
	 * 400 `invalid_preset`，写明是哪个密钥。
	 */
	copy: endpoint({
		method: "POST",
		path: "/orchestrations/:id/presets/:presetId/copy",
		summary: "复制一个运行预设",
		effect: "write",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["presets", "copy"],
		params: PresetIdParams,
		body: z.strictObject({ name: PresetName }),
		requestError: () => ({ code: "invalid_preset" }),
		response: PresetView,
	}),
	/**
	 * 删除运行预设（204）。已有运行上记下的预设 ID、名称和预设参数的名单不受影响。
	 * 预设不存在或不属于这个场景时 404 `preset_not_found`。场景归档期间也能删除。
	 */
	remove: endpoint({
		method: "DELETE",
		path: "/orchestrations/:id/presets/:presetId",
		summary: "删除一个运行预设",
		effect: "write",
		resource: { kind: "scenario", target: { params: "id" } },
		removes: true,
		client: true,
		key: ["presets", "remove"],
		params: PresetIdParams,
		response: z.undefined(),
	}),
};

export type PresetChanges = z.infer<typeof PresetChanges>;
export type PresetParamView = z.infer<typeof PresetParamView>;
export type PresetProblemView = z.infer<typeof PresetProblemView>;
export type PresetWarningView = z.infer<typeof PresetWarningView>;
export type PresetView = z.infer<typeof PresetView>;
export type PresetParamInput = z.infer<typeof PresetParamInput>;
