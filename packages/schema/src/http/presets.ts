import { z } from "zod";
import { codePointLength } from "../display-text.js";
import { endpoint, Timestamp } from "./contract.js";

/**
 * 运行预设（GLOSSARY「运行预设」，ADR 0024）相关接口的契约（约定见 ./contract.ts）。
 *
 * 运行预设是场景的设置，和运行通知一样不属于场景版本：增删改立即生效，不产生新版本。
 * 每个预设固定入口节点的一部分参数（预设参数），按参数名称对照场景最新版本的入口参数声明。
 * 触发时带上预设的 ID（runsApi.trigger 的 `preset`），预设参数由控制面填入预设的值。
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
 * 预设里的一个预设参数。`secret`、`keepable` 都只说**已经存下的这个值**（控制面的判断，ADR 0033；页面、命令行读这两项，
 * 不自己按声明推）。修改时重新给的值是不是 secret，看入口参数现在的声明，不看这两项。
 */
export const PresetParamView = z.object({
	name: z.string(),
	/**
	 * 存下的值是不是 secret：这个值存下时是 secret 的（之后声明改成普通参数、删掉、删掉后以普通参数重新出现都还是），或者最新版本里
	 * 声明为 secret 的，或者它已不在入口参数里。是 true 时 `value` 是 `******`；用这个预设触发时请求里给它任何值都被拒绝。
	 */
	secret: z.boolean(),
	/**
	 * 修改时能不能写 `{name, keep: true}` 沿用存下的值：参数还在声明里、按 secret 对待、预设里有值、值不是空的、符合现在的类型。
	 * 和修改时的检查是同一个判断：是 true 时提交 keep 一定被接受，是 false 时一定被拒绝。为 false 时要么重新给值，
	 * 要么（参数已不在入口参数里：重新给值也会被拒绝）把它从预设里去掉。
	 */
	keepable: z.boolean(),
	/** 固定的值；secret 时是 `******`。 */
	value: z.unknown(),
});

/**
 * 预设和最新版本对不上的一处（GLOSSARY「失效的运行预设」）：`missing` 是预设参数已不存在（被删除或改名），
 * `type_mismatch` 是保存的值不符合它现在的类型。
 */
export const PresetProblemView = z.object({
	/** 有问题的预设参数的名称。 */
	param: z.string(),
	/** 给代码按原因分支用；要显示给人看，用 `message`。 */
	reason: z.enum(["missing", "type_mismatch"]),
	/**
	 * 写成一句话的原因：哪个参数、什么问题，类型不对时写明它现在的类型，例如「参数 host 已不存在」。
	 * 控制台和命令行都直接显示它，409 `preset_invalid` 和 `preset_invalidated` 警告的消息里也是同样的写法。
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
	/** 最后修改人的昵称。 */
	updated_by: z.string(),
	/** 最后修改时间（控制面时间）。 */
	updated_at: Timestamp,
});

/**
 * 请求体里的一个预设参数：`{name, value}` 是参数名和固定的值；`{name, keep: true}` 沿用这个预设里这个 secret 参数原来的值
 * （接口不返回 secret 的原值，修改时不重新输入就写它），不能和 `value` 一起给。`keep` 只能用在预设视图里 `keepable` 是 true
 * 的参数上（所以新建时不能用），沿用的值带着原来的 secret 标记（ADR 0033）。重新给的 `value` 按入口参数现在的声明定是不是
 * secret：声明是普通参数时，新值按普通参数保存、读取时明文。两项都没有给时 400 `invalid_preset`，指出缺的是 `value`。
 */
export const PresetParamInput = z.strictObject({
	/** 入口参数的名称。 */
	name: z.string(),
	/** 固定的值（预设参数取它保存的值，触发时不能改）。和 `keep` 二选一。 */
	value: z.unknown().optional(),
	/** 写 `true` 表示沿用这个预设里这个 secret 参数原来的值（接口不返回 secret 的原值）；只能用在已经有值的 secret 参数上。 */
	keep: z.literal(true).optional(),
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
	 * 预设参数已不存在或保存的值不符合现在的类型时是失效的运行预设。场景不存在时 404 `not_found`。
	 */
	list: endpoint({
		method: "GET",
		path: "/orchestrations/:id/presets",
		summary: "列出一个场景的运行预设（固定的入口参数取值，含失效的）",
		effect: "read",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["presets", "list"],
		params: IdParams,
		response: z.object({ presets: z.array(PresetView) }),
	}),
	/**
	 * 新建运行预设（201，需要昵称请求头，昵称记为最后修改人）。`params` 是预设参数的完整清单，
	 * 对照最新版本检查：参数已声明、值符合类型（不做类型转换，`json` 接受任何值）、字符串不为空，
	 * 至少一个参数，不能重复；secret 参数也能设为预设参数，值明文保存，所有响应里只返回打码后的值。
	 * 不通过时 400 `invalid_preset`，details 是 zod 格式的问题清单（`path` 指出字段，`message` 写明原因）；
	 * 入口节点没有声明参数（包括场景还没有版本）时同样是 `invalid_preset`；新建时没有原值可沿用，用 `keep` 也是 `invalid_preset`。
	 * 名称在场景内已被占用时 409 `preset_name_taken`。场景不存在时 404 `not_found`。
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
	 * 修改运行预设（需要昵称请求头，昵称和时间记为最后修改人）：立即生效，不产生新的场景版本；
	 * 两个人同时改时后保存的覆盖先保存的，不做冲突检测。请求体见 {@link PresetChanges}：没有 `params` 时只改名称和说明；
	 * 给了 `params` 时 400 `invalid_preset` 的规则同新建；其中 secret 参数不重新输入时写 `{name, keep: true}` 沿用原值，
	 * `keep` 用在非 secret 参数上，或者这个预设里原来没有值的参数上，同样是 `invalid_preset`。
	 * 请求体不符合要求（含没有任何要修改的字段）同样是 400 `invalid_preset`。
	 * 新名称被场景里别的预设占用时 409 `preset_name_taken`。预设不存在或不属于这个场景时 404 `preset_not_found`。
	 * 场景归档期间也能修改。
	 */
	update: endpoint({
		method: "PATCH",
		path: "/orchestrations/:id/presets/:presetId",
		summary: "修改一个运行预设（一组固定的入口参数取值）",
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
	 * 复制运行预设（201，需要昵称请求头）：在控制面复制，说明和预设参数（包括 secret 的值）不变，新的 ID，
	 * 请求体里是新名称（规则同新建），最后修改人记为复制的人。新名称已被占用时 409 `preset_name_taken`，
	 * 预设不存在或不属于这个场景时 404 `preset_not_found`。场景归档期间也能复制。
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
	 * 删除运行预设（204，需要昵称请求头）。已有运行上记下的预设 ID、名称和预设参数的名单不受影响。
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
export type PresetView = z.infer<typeof PresetView>;
export type PresetParamInput = z.infer<typeof PresetParamInput>;
