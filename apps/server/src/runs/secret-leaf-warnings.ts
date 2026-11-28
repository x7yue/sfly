import type { RunPlan } from "../engine/chain.js";
import { MIN_LEAF_CHARS, shortLeafCount } from "../logs/secrets.js";
import type { PreflightProblem } from "./preflight.js";
import type { TriggerPreset } from "./withheld-secrets.js";

/**
 * 预检的警告：值是对象或数组的 secret 参数，里面有太短的字符串或数字叶子（不到 {@link MIN_LEAF_CHARS} 个字符）。
 * 它们单独出现在日志、输出里时不会被打码（#479 的决定：短叶子多是配置里的标签和开关，按子串打码会把日志换得没法读），
 * 整个对象被原样写出时才会随整段一起盖住。要打码的短值应该单独做成一个 secret 参数。
 *
 * 看的是预检时已经知道、这次触发实际会用的值（{@link triggerInputs}，和触发准入同一个函数）：计划里各条链入口 secret 参数的默认值，
 * 和运行预设里按 secret 对待的值（原值，只在这里读，响应里只有个数，不写出值）。会话不解析 secret 参数时，去掉的默认值和预设值不在这里；
 * 触发请求里临时给的值预检时还不知道，也不在这里。
 */
export function secretLeafWarnings({
	plan,
	presets,
}: {
	plan: RunPlan;
	presets: readonly TriggerPreset[];
}): PreflightProblem[] {
	const warnings: PreflightProblem[] = [];
	for (const { entry } of plan.chains.values()) {
		for (const param of entry.params) {
			if (!param.secret) continue;
			const count = shortLeafCount(param.default);
			if (count > 0) {
				warnings.push({
					code: "secret_short_leaf",
					node_id: entry.id,
					message: `参数 ${param.name}（${entry.kind === "entry" ? "入口节点" : "子流程入口节点"} ${entry.id}）是值为对象的 secret 参数，默认值里有 ${count} 个短于 ${MIN_LEAF_CHARS} 个字符的字符串或数字：${HOW}`,
				});
			}
		}
	}
	for (const preset of presets) {
		for (const [name, value] of Object.entries(preset.values)) {
			const count = preset.secrets.has(name) ? shortLeafCount(value) : 0;
			if (count > 0) {
				warnings.push({
					code: "secret_short_leaf",
					message: `运行预设「${preset.name}」里 secret 参数 ${name} 的值有 ${count} 个短于 ${MIN_LEAF_CHARS} 个字符的字符串或数字：${HOW}`,
				});
			}
		}
	}
	return warnings;
}

const HOW =
	"它们单独出现在日志、输出里时不会被打码（整个对象被原样写出时才会）；要打码的短值请单独做成一个 secret 参数";
