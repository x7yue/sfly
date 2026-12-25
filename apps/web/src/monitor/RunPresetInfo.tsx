import type { RunPresetView } from "@sfly/schema";
import { MemberText, UntrustedParts } from "#/components/untrusted-text";
import { presetLabelParts } from "#/lib/member-fields";
import { fixed, untrustedPartsPlain } from "#/lib/untrusted-text";
import { Badge } from "@/components/ui/badge";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/**
 * 监控页顶栏上这个运行用的运行预设：「预设：<触发时的名称>」（有本次临时修改时标出「已临时修改」），
 * 悬停、聚焦后按回车或点击展开预设参数的名单，区分沿用预设值的参数与本次触发时临时修改的参数。
 */
export function RunPresetInfo({ preset }: { preset: RunPresetView }) {
	const overriddenSet = new Set(preset.overridden_params ?? []);
	const kept = preset.params.filter((name) => !overriddenSet.has(name));
	const overridden = preset.params.filter((name) => overriddenSet.has(name));
	const hasOverridden = overridden.length > 0;
	const triggerParts = hasOverridden
		? [...presetLabelParts(preset.name), fixed` · 已临时修改`]
		: presetLabelParts(preset.name);
	return (
		<Popover>
			<PopoverTrigger
				openOnHover
				delay={150}
				className="h-6.5 min-w-28 shrink-[2] cursor-pointer truncate rounded-md px-1.5 text-meta text-ink-subtle hover:bg-secondary hover:text-foreground"
			>
				<UntrustedParts parts={triggerParts} />
			</PopoverTrigger>
			<PopoverContent
				aria-label={untrustedPartsPlain(presetLabelParts(preset.name))}
				align="start"
				className="flex w-76 flex-col gap-2.5 p-3"
			>
				{kept.length > 0 && (
					<div className="flex flex-col gap-1.5">
						<p className="m-0 text-meta text-ink-subtle wrap-anywhere">
							以下参数沿用了预设「
							<MemberText field="preset.name" text={preset.name} />
							」的值：
						</p>
						<ul
							aria-label={hasOverridden ? "沿用预设的参数" : "预设参数"}
							className="m-0 flex list-none flex-wrap gap-1.5 p-0"
						>
							{kept.map((name) => (
								<li key={name}>
									<Badge className="font-mono">
										<MemberText field="param.name" text={name} />
									</Badge>
								</li>
							))}
						</ul>
					</div>
				)}
				{hasOverridden && (
					<div className="flex flex-col gap-1.5">
						<p className="m-0 text-meta text-ink-subtle wrap-anywhere">
							{kept.length > 0 ? (
								"以下预设参数在本次运行时已临时修改（仅本次生效）："
							) : (
								<>
									预设「
									<MemberText field="preset.name" text={preset.name} />
									」的以下参数在本次运行时已临时修改（仅本次生效）：
								</>
							)}
						</p>
						<ul aria-label="已临时修改的参数" className="m-0 flex list-none flex-wrap gap-1.5 p-0">
							{overridden.map((name) => (
								<li key={name}>
									<Badge variant="warn" className="font-mono">
										<MemberText field="param.name" text={name} />
									</Badge>
								</li>
							))}
						</ul>
					</div>
				)}
			</PopoverContent>
		</Popover>
	);
}
