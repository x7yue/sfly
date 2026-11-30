import { type DocumentWarningView, PRESET_INVALIDATED_WARNING } from "@sfly/schema";
import { notify } from "#/components/feedback/notify";
import { UntrustedParts } from "#/components/untrusted-text";
import { member } from "#/lib/member-fields";
import { fixed, type TextPart, untrusted } from "#/lib/untrusted-text";

/**
 * 保存或恢复出新版本的警告里，会让运行预设失效的（`preset_invalidated`）和其他警告分开：
 * 它不是「触发运行前需要处理」的警告，有单独的一条提示，不和其他警告一起计数。
 */
export function splitPresetWarnings(warnings: DocumentWarningView[]) {
	const isPreset = (w: DocumentWarningView) => w.code === PRESET_INVALIDATED_WARNING;
	return {
		presets: warnings.filter(isPreset),
		rest: warnings.filter((w) => !isPreset(w)),
	};
}

/**
 * 一条「运行预设「名称」已失效：原因」：控制面把预设名拼进了句子，另在 `target` 里给了原名（#714）。句子以它开头时，预设名在自己的
 * 边界上按字段表显示，原因另作一段（原因里的参数名两边是空格，整句处理时位置规则照样判断得到）；不是这个样子的（比控制台新的写法）
 * 整句当作别人写的一段。
 */
export function invalidatedParts(warning: DocumentWarningView): TextPart[] {
	const head = warning.target === undefined ? undefined : `运行预设「${warning.target}」`;
	if (warning.target === undefined || head === undefined || !warning.message.startsWith(head)) {
		return [untrusted(warning.message)];
	}
	return [
		fixed`运行预设「`,
		member("preset.name", warning.target),
		fixed`」`,
		untrusted(warning.message.slice(head.length)),
	];
}

/**
 * 新版本让一些运行预设失效了（GLOSSARY「失效的运行预设」）：列出这些预设和原因。只是提示，版本已经保存。
 * 它们不是「触发运行前需要处理」的警告，所以不和其他警告一起计数。
 */
export function notifyInvalidatedPresets(warnings: DocumentWarningView[]) {
	if (warnings.length === 0) return;
	notify.warning(`${warnings.length} 个运行预设已失效`, {
		description: (
			<ul className="m-0 flex list-none flex-col gap-1 p-0">
				{warnings.map((w) => (
					<li key={w.message}>
						<UntrustedParts parts={invalidatedParts(w)} />
					</li>
				))}
			</ul>
		),
	});
}
