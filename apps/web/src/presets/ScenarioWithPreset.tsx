import type { RunListPreset } from "@sfly/schema";
import { member, presetLabelParts } from "#/lib/member-fields";
import { Truncate } from "@/components/ui/truncate";

/**
 * 运行记录里的场景名：这个运行用了运行预设时，后面跟次要文字「预设：<触发时的名称>」。
 * 没用预设时就是场景名本身，和没有这个功能时的显示完全一样。
 */
export function ScenarioWithPreset({
	name,
	preset,
	className,
}: {
	name: string;
	preset: Pick<RunListPreset, "name"> | null;
	className?: string;
}) {
	// 场景名、预设名是成员写的：按字段表各自是一段（#714）。
	const scenario = <Truncate className={className} parts={[member("scenario.name", name)]} />;
	if (!preset) return scenario;
	return (
		<span className="flex min-w-0 items-baseline gap-2">
			{scenario}
			<Truncate
				className="max-w-[45%] text-meta text-muted-foreground"
				parts={presetLabelParts(preset.name)}
			/>
		</span>
	);
}
